/**
 * Thunderbird AI Bridge — Background Script (v2)
 *
 * Pure WebExtension — no Experiment APIs.
 * Connects to local Node.js bridge via WebSocket.
 * Handles requests using messenger.* APIs.
 */

const WS_URL = "ws://127.0.0.1:7701";
// Reconnect backoff while the bridge is absent: 3s, 6s, 12s, then every 15s. Cuts idle wakeups
// without making a freshly started bridge wait long for the extension.
const RECONNECT_BASE_MS = 3000;
const RECONNECT_MAX_MS = 15000;
// Max per-message operations (each one or two messenger.* calls) in flight across all requests.
const IPC_CONCURRENCY = 8;
const BASE64_CHUNK_SIZE = 0x8000;
const MARK_ALL_READ_BATCH_SIZE = 50;
const CONTACT_DELETE_LIMIT = 50;

let ws = null;
let reconnectTimer = null;
let reconnectDelay = RECONNECT_BASE_MS;
let ipcInFlight = 0;
const ipcQueue = [];

// ─── WebSocket Connection ───────────────────────────────────────────

function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

  let socket;
  try {
    socket = new WebSocket(WS_URL);
  } catch (err) {
    console.log("[tb-ai] WebSocket create failed:", err.message);
    scheduleReconnect();
    return;
  }
  ws = socket;

  socket.onopen = () => {
    console.log("[tb-ai] Connected to bridge");
    reconnectDelay = RECONNECT_BASE_MS;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  socket.onmessage = async (event) => {
    let request;
    try {
      request = JSON.parse(event.data);
    } catch (e) {
      return;
    }

    try {
      const result = await handleRequest(request);
      socket.send(JSON.stringify({ id: request.id, result }));
    } catch (err) {
      socket.send(JSON.stringify({
        id: request.id,
        error: { message: err.message, code: err.code, stack: err.stack },
      }));
    }
  };

  // Only clear `ws` if it is still this socket: a late event from a replaced socket must not
  // drop the current connection.
  socket.onclose = () => {
    console.log("[tb-ai] Disconnected from bridge");
    if (ws === socket) ws = null;
    scheduleReconnect();
  };

  socket.onerror = () => {
    console.log("[tb-ai] WebSocket error, will reconnect");
    if (ws === socket) ws = null;
    scheduleReconnect();
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

/**
 * Inserts content at the top of a compose editor and leaves the rest alone. Replacing the whole
 * body with setComposeDetails loses the native state of quoted inline images (#50).
 * `content` is text for a plain-text editor, otherwise HTML.
 */
async function prependToComposeEditor(tabId, content, isPlainText) {
  function insert(content, isPlainText) {
    const range = document.createRange();
    range.selectNodeContents(document.body);
    range.collapse(true);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.body.focus();
    if (!document.execCommand(isPlainText ? "insertText" : "insertHTML", false, content)) {
      throw new Error("Could not insert text into the native compose editor");
    }
    return true;
  }
  const result = await messenger.tabs.executeScript(tabId, {
    code: `(${insert.toString()})(${JSON.stringify(content)}, ${JSON.stringify(isPlainText)})`,
  });
  if (result?.length !== 1 || result[0] !== true) throw new Error("Insertion into the compose editor was not confirmed");
}

/**
 * HTML for plain text: a paragraph per blank-line block, <br> for single line breaks. Built as
 * nodes in an inert document, so the text cannot become markup. Line breaks use <br> rather than
 * white-space: pre-wrap, which Outlook ignores.
 */
function plainTextToHtml(text) {
  const doc = new DOMParser().parseFromString("", "text/html");
  const block = doc.createElement("div");
  for (const paragraph of text.trim().split(/\n\s*\n/)) {
    const p = doc.createElement("p");
    paragraph.split("\n").forEach((line, i) => {
      if (i) p.append(doc.createElement("br"));
      p.append(line);
    });
    block.append(p);
  }
  return block.outerHTML;
}

// Start connection
connect();

// Coming back from idle or sleep: retry right away instead of waiting out the backoff.
if (typeof messenger !== "undefined" && messenger.idle?.onStateChanged) {
  messenger.idle.onStateChanged.addListener((state) => {
    if (state !== "active") return;
    reconnectDelay = RECONNECT_BASE_MS;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    connect();
  });
}

// ─── Request Router ─────────────────────────────────────────────────

async function handleRequest({ method, path, body }) {
  if (body != null) {
    if (typeof body !== "object" || Array.isArray(body)) throw invalidArgs("body must be an object");
    for (const key of ["send", "draft", "open", "isHTML", "replyAll", "inline", "read", "flagged", "junk",
      "unreadOnly", "hasAttachment", "includeJunk"]) {
      if (body[key] !== undefined && typeof body[key] !== "boolean") throw invalidArgs(`${key} must be boolean`);
    }
    const validId = (id) => Number.isSafeInteger(id) && id > 0;
    if ((body.messageId !== undefined && !validId(body.messageId)) ||
        (body.messageIds !== undefined && (!Array.isArray(body.messageIds) || !body.messageIds.every(validId)))) {
      throw invalidArgs("message IDs must be positive integers");
    }
  }

  // ─── Account access (#18) ───────────────────────────────────────
  // Accounts outside the user's selection are invisible: anything addressed in them is "not found".
  const access = await loadAccountAccess();
  const canSee = (accountId) => !access.accounts || access.accounts.has(accountId);
  if (access.accounts) await enforceAccountAccess(path, body, canSee);
  // Send block: unless the user allowed it in the add-on options, agents only get drafts.
  const sendPolicy = await loadSendPolicy();
  if (body?.send === true && ["/compose", "/reply", "/forward"].includes(path) && !sendPolicy.allowSend) {
    throw Object.assign(new Error(
      "Sending is turned off in the Thunderbird AI Bridge options, so nothing was created or sent. " +
      "Save a draft (mode draft) or open it for the user (mode open); the user can allow direct sending in the add-on options."
    ), { code: "SEND_DISABLED" });
  }
  if (path === "/access" && method === "GET") {
    return { mode: access.mode, accounts: access.accounts ? [...access.accounts] : "all", sendAllowed: sendPolicy.allowSend };
  }

  // Health
  if (path === "/health") {
    return { status: "ok", version: messenger.runtime.getManifest().version, thunderbird: true };
  }

  // ─── Accounts ───────────────────────────────────────────────────

  if (path === "/accounts" && method === "GET") {
    const accounts = (await messenger.accounts.list(true)).filter((a) => canSee(a.id));
    return accounts.map((a) => ({
      id: a.id,
      name: a.name,
      type: a.type,
      identities: a.identities?.map((id) => ({
        email: id.email, name: id.name, id: id.id,
      })),
      rootFolder: a.rootFolder
        ? { id: a.rootFolder.id, name: a.rootFolder.name }
        : null,
    }));
  }

  // Account by ID
  const acctMatch = path.match(/^\/accounts\/([^/]+)$/);
  if (acctMatch && method === "GET") {
    const account = await messenger.accounts.get(acctMatch[1], true);
    if (!account) return { error: "Account not found" };
    return account;
  }

  // Account folders
  const foldersMatch = path.match(/^\/accounts\/([^/]+)\/folders$/);
  if (foldersMatch && method === "GET") {
    const account = await messenger.accounts.get(foldersMatch[1], true);
    if (!account) return { error: "Account not found" };
    return await flattenFolders(account.rootFolder);
  }

  // ─── Identities ────────────────────────────────────────────────

  if (path === "/identities" && method === "GET") {
    const accounts = (await messenger.accounts.list(true)).filter((a) => canSee(a.id));
    const identities = [];
    for (const acct of accounts) {
      for (const id of (acct.identities || [])) {
        identities.push({ id: id.id, email: id.email, name: id.name, accountId: acct.id });
      }
    }
    return identities;
  }

  // ─── Folders ────────────────────────────────────────────────────

  if (path === "/folders/info" && method === "POST") {
    const { folderId } = body || {};
    const folder = await messenger.folders.get(folderId, false);
    if (!folder) return { error: "Folder not found" };
    const info = folder.isRoot ? {} : await messenger.folders.getFolderInfo(folder);
    return {
      id: folder.id, name: folder.name, path: folder.path, type: folder.type,
      unreadMessageCount: info.unreadMessageCount || 0,
      totalMessageCount: info.totalMessageCount || 0,
      newMessageCount: info.newMessageCount || 0,
      accountId: folder.accountId,
    };
  }

  if (path === "/folders/create" && method === "POST") {
    const { parentFolderId, name } = body || {};
    const parent = await messenger.folders.get(parentFolderId, false);
    const newFolder = await messenger.folders.create(parent, name);
    return { success: true, folder: { id: newFolder.id, name: newFolder.name, path: newFolder.path } };
  }

  if (path === "/folders/rename" && method === "POST") {
    const { folderId, newName } = body || {};
    const folder = await messenger.folders.get(folderId, false);
    const renamed = await messenger.folders.rename(folder, newName);
    return { success: true, folder: { id: renamed.id, name: renamed.name, path: renamed.path } };
  }

  if (path === "/folders/delete" && method === "POST") {
    const { folderId } = body || {};
    const folder = await messenger.folders.get(folderId, false);
    await messenger.folders.delete(folder);
    return { success: true };
  }

  if (path === "/folders/move" && method === "POST") {
    const { folderId, parentFolderId } = body || {};
    requireNonEmptyString(folderId, "folderId");
    requireNonEmptyString(parentFolderId, "parentFolderId");
    if (folderId === parentFolderId) throw invalidArgs("folderId and parentFolderId must differ");
    const folder = await getVisibleFolder(folderId, canSee);
    const parent = await getVisibleFolder(parentFolderId, canSee);
    if (folder.isRoot) throw invalidArgs("an account root folder cannot be moved");
    const moved = await messenger.folders.move(folder, parent);
    return {
      success: true,
      folder: { id: moved.id, name: moved.name, path: moved.path, accountId: moved.accountId },
      parentFolderId: parent.id,
    };
  }

  if (path === "/folders/mark-all-read" && method === "POST") {
    const { folderId } = body || {};
    requireNonEmptyString(folderId, "folderId");
    const folder = await getVisibleFolder(folderId, canSee);
    // There is no native folder-level mark-all-read WebExtension API. List unread messages,
    // then update them in bounded batches through the per-message messages.update API.
    const unread = await collectMessages(
      () => messenger.messages.list(folder), Infinity, { unreadOnly: true }
    );
    for (let offset = 0; offset < unread.messages.length; offset += MARK_ALL_READ_BATCH_SIZE) {
      const batch = unread.messages.slice(offset, offset + MARK_ALL_READ_BATCH_SIZE).map((m) => m.id);
      await mapWithIpcLimit(batch, (id) => messenger.messages.update(id, { read: true }));
    }
    return { success: true, folderId: folder.id, markedRead: unread.messages.length };
  }

  // ─── Search ─────────────────────────────────────────────────────

  const visibleMsg = (m) => canSee(m.folder?.accountId);

  if (path === "/messages/search" && method === "POST") {
    const { query, accountId, fromAddress, toAddress, subject,
            unreadOnly, flagged, limit = 25, fromDate, toDate,
            folderId, tag, hasAttachment, sizeMin, sizeMax,
            includeJunk, headerMessageId, searchMode = "fulltext" } = body || {};
    const q = {};
    // fullText uses Thunderbird's global search index (subject, body, author) and is fast on
    // large mailboxes; body scans message bodies and can time out there.
    let mode = query ? (searchMode === "body" ? "body" : "fulltext") : null;
    if (mode === "fulltext") q.fullText = query;
    if (mode === "body") q.body = query;
    for (const [key, value] of [["fromAddress", fromAddress], ["toAddress", toAddress]]) {
      if (value !== undefined && value !== null && typeof value !== "string") throw invalidArgs(`${key} must be a string`);
    }
    if (accountId) q.accountId = accountId;
    // A domain or part of an address finds nothing natively (#52): match those here instead.
    const fromPart = fromAddress ? partialAddress(fromAddress) : null;
    const toPart = toAddress ? partialAddress(toAddress) : null;
    if (fromAddress && fromPart === null) q.author = fromAddress;
    if (toAddress && toPart === null) q.recipients = toAddress;
    if (subject) q.subject = subject;
    if (headerMessageId) q.headerMessageId = stripAngleBrackets(headerMessageId);
    if (unreadOnly) q.unread = true;
    if (flagged !== undefined) q.flagged = flagged;
    if (fromDate) q.fromDate = new Date(fromDate);
    if (toDate) q.toDate = new Date(toDate);
    if (folderId) q.folderId = folderId;
    if (hasAttachment) q.attachment = true;
    if (!includeJunk) q.junk = false;
    // Native filters run before the limit; filtering the returned page afterwards misses matches.
    if (tag) q.tags = { mode: "all", tags: { [tag]: true } };
    if (sizeMin != null || sizeMax != null) {
      q.size = {};
      if (sizeMin != null) q.size.min = sizeMin;
      if (sizeMax != null) q.size.max = sizeMax;
    }

    // messages.query returns database order, not date order (see #15): sort every match newest
    // first before `limit` is applied, otherwise a broad search returns the oldest matches.
    const newestFirst = (a, b) => new Date(b.date) - new Date(a.date);
    const recipientsOf = (m) => [...(m.recipients || []), ...(m.ccList || []), ...(m.bccList || [])];
    const accept = (m) => visibleMsg(m) &&
      (fromPart === null || (m.author || "").toLowerCase().includes(fromPart)) &&
      (toPart === null || recipientsOf(m).some((r) => String(r).toLowerCase().includes(toPart)));
    const run = () => collectMessages(() => messenger.messages.query(q), limit,
      { accept, compare: newestFirst });
    let result;
    try {
      result = await run();
    } catch (e) {
      if (mode !== "fulltext") throw e;
      // Older Thunderbird without fullText support: fall back to a body scan.
      delete q.fullText;
      q.body = query;
      mode = "body";
      result = await run();
    }
    if (mode) result.searchMode = mode;
    return result;
  }

  // ─── List messages in folder ────────────────────────────────────

  if (path === "/messages/list" && method === "POST") {
    const { folderId, limit = 25, unreadOnly = false,
            offset = 0, sort, sortOrder = "desc", flagged } = body || {};
    const folder = await messenger.folders.get(folderId, false);
    if (!folder) return { error: "Folder not found" };
    // Thunderbird lists messages in database order, not by date, so sorting has to see the
    // whole (filtered) folder before offset/limit are applied — otherwise the "newest" page
    // is just the first N messages re-ordered. collectMessages does that when given `compare`.
    const dir = sortOrder === "asc" ? 1 : -1;
    const compare = sort ? (a, b) => {
      if (sort === "date") return dir * (new Date(a.date) - new Date(b.date));
      if (sort === "from") return dir * (a.author || "").localeCompare(b.author || "");
      if (sort === "subject") return dir * (a.subject || "").localeCompare(b.subject || "");
      if (sort === "size") return dir * ((a.size || 0) - (b.size || 0));
      return 0;
    } : null;
    const result = await collectMessages(
      () => messenger.messages.list(folder), limit,
      { unreadOnly, flaggedOnly: flagged || false, offset, compare, accept: bulkMessageFilter(body || {}) }
    );
    // Lets `tb bulk move` refuse to run against an older add-on that ignores the filters.
    return { ...result, bulkFiltersApplied: true };
  }

  // ─── Read batch ─────────────────────────────────────────────────

  if (path === "/messages/read-batch" && method === "POST") {
    const { messageIds } = body || {};
    return await mapWithIpcLimit(messageIds || [], async (id) => {
      try {
        const [msg, full] = await Promise.all([
          messenger.messages.get(id),
          messenger.messages.getFull(id),
        ]);
        return { ...formatMessage(msg), parts: readParts(full) };
      } catch (e) {
        return { id, error: e.message };
      }
    });
  }

  // ─── Fetch (force download) ─────────────────────────────────────

  if (path === "/messages/fetch" && method === "POST") {
    if (body.messageId) {
      const raw = await messenger.messages.getRaw(body.messageId);
      return { downloaded: true, size: typeof raw === "string" ? raw.length : 0 };
    }
    if (body.folderId) {
      const folder = await messenger.folders.get(body.folderId, false);
      const result = await collectMessages(() => messenger.messages.list(folder), body.limit ?? 100);
      const fetched = await fetchRawAll(result.messages);
      return { fetched, total: result.messages.length };
    }
    return { error: "Provide messageId or folderId" };
  }

  // ─── Archive ────────────────────────────────────────────────────

  if (path === "/messages/archive" && method === "POST") {
    const { messageIds } = body || {};
    await messenger.messages.archive(messageIds);
    return { success: true, archived: messageIds.length };
  }

  // ─── Move ───────────────────────────────────────────────────────

  if (path === "/messages/move" && method === "POST") {
    const { messageIds, destinationFolderId } = body;
    const folder = await messenger.folders.get(destinationFolderId, false);
    await messenger.messages.move(messageIds, folder);
    return { success: true, moved: messageIds.length };
  }

  // ─── Copy ───────────────────────────────────────────────────────

  if (path === "/messages/copy" && method === "POST") {
    const { messageIds, destinationFolderId } = body;
    const folder = await messenger.folders.get(destinationFolderId, false);
    await messenger.messages.copy(messageIds, folder);
    return { success: true, copied: messageIds.length };
  }

  // ─── Delete ─────────────────────────────────────────────────────

  if (path === "/messages/delete" && method === "POST") {
    const { messageIds, permanent = false } = body;
    await messenger.messages.delete(messageIds, permanent);
    return { success: true, deleted: messageIds.length };
  }

  // ─── Update (mark read/flagged/junk/tags) ───────────────────────

  if (path === "/messages/update" && method === "POST") {
    const { messageId, read, flagged, junk, tags } = body;
    const props = {};
    if (read !== undefined) props.read = read;
    if (flagged !== undefined) props.flagged = flagged;
    if (junk !== undefined) props.junk = junk;
    if (tags !== undefined) props.tags = tags;
    await messenger.messages.update(messageId, props);
    return { success: true };
  }

  if (path === "/messages/display" && method === "POST") {
    const { messageId, where } = body || {};
    if (!Number.isSafeInteger(messageId) || messageId <= 0) {
      throw invalidArgs("messageId must be a positive integer");
    }
    if (where !== undefined && where !== "tab" && where !== "window") {
      throw invalidArgs('where must be "tab" or "window" (omit it to follow the user\'s preference)');
    }
    const msg = await getVisibleMessage(messageId, canSee);
    const opened = await messenger.messageDisplay.open({ messageId: msg.id, ...(where ? { location: where } : {}) });
    return { success: true, messageId: msg.id, where: where ?? null, tabId: opened?.id ?? null };
  }

  // ─── Message sub-routes (order matters: specific before generic) ─

  // Raw message
  const rawMatch = path.match(/^\/messages\/(\d+)\/raw$/);
  if (rawMatch && method === "GET") {
    const raw = await messenger.messages.getRaw(parseInt(rawMatch[1]));
    return { raw };
  }

  // Headers only
  const headersMatch = path.match(/^\/messages\/(\d+)\/headers$/);
  if (headersMatch && method === "GET") {
    const msgId = parseInt(headersMatch[1]);
    const msg = await messenger.messages.get(msgId);
    return formatMessage(msg);
  }

  // Full read including HTML
  const fullMatch = path.match(/^\/messages\/(\d+)\/full$/);
  if (fullMatch && method === "GET") {
    const msgId = parseInt(fullMatch[1]);
    const msg = await messenger.messages.get(msgId);
    const full = await messenger.messages.getFull(msgId);
    return { ...formatMessage(msg), parts: readParts(full) };
  }

  // Download state: retrieve the message (errors propagate), then read Thunderbird's own
  // partial-message flag. An empty or attachment-only body is not "headers only".
  const downloadMatch = path.match(/^\/messages\/(\d+)\/(check-download|download-status)$/);
  if (downloadMatch && method === "GET") {
    const msgId = parseInt(downloadMatch[1]);
    await messenger.messages.getFull(msgId);
    const msg = await messenger.messages.get(msgId);
    const downloadState = msg.headersOnly ? "headers_only" : "full";
    if (downloadMatch[2] === "download-status") {
      return { state: downloadState, size: msg.size };
    }
    return {
      id: msg.id, downloadState, size: msg.size,
      hasBody: downloadState === "full",
      hasAttachments: (await messenger.messages.listAttachments(msgId)).length > 0,
    };
  }

  // Attachments list (native metadata; includes text/* attachments)
  const attachmentsMatch = path.match(/^\/messages\/(\d+)\/attachments$/);
  if (attachmentsMatch && method === "GET") {
    return await messenger.messages.listAttachments(parseInt(attachmentsMatch[1]));
  }

  // Download specific attachment
  const attachmentMatch = path.match(/^\/messages\/(\d+)\/attachment$/);
  if (attachmentMatch && method === "POST") {
    const msgId = parseInt(attachmentMatch[1]);
    const { partName } = body || {};
    const file = await messenger.messages.getAttachmentFile(msgId, partName);
    const buffer = await file.arrayBuffer();
    const base64 = bytesToBase64(new Uint8Array(buffer));
    return { name: file.name, size: file.size, contentType: file.type, data: base64 };
  }

  // Thread
  const threadMatch = path.match(/^\/messages\/(\d+)\/thread$/);
  if (threadMatch && method === "GET") {
    const msgId = parseInt(threadMatch[1]);
    const msg = await messenger.messages.get(msgId);

    // getFull() does not reliably expose RFC 2822 headers; parse them from the raw source.
    let ids = new Set();
    try {
      const raw = await messenger.messages.getRaw(msgId);
      if (typeof raw === "string") ids = buildThreadIds(raw);
    } catch {}
    if (ids.size === 0) {
      try {
        const full = await messenger.messages.getFull(msgId);
        const header = (name) => full.headers?.[name]?.[0] || "";
        ids = new Set([
          ...parseReferences(header("references")),
          ...parseReferences(header("in-reply-to")),
          stripAngleBrackets(header("message-id")),
        ].filter(Boolean));
      } catch {}
    }
    // messages.query() matches headerMessageId without angle brackets
    if (msg?.headerMessageId) ids.add(stripAngleBrackets(msg.headerMessageId));

    const seen = new Set();
    const thread = [];
    const add = (m, threadMatch) => {
      if (seen.has(m.id) || !canSee(m.folder?.accountId)) return;
      seen.add(m.id);
      thread.push({ ...m, threadMatch }); // already formatted by collectMessages
    };

    // Upstream: every message named in References / In-Reply-To
    const pages = await mapWithIpcLimit([...ids], async (hdrId) => {
      try {
        return (await collectMessages(() => messenger.messages.query({ headerMessageId: hdrId }), Infinity)).messages;
      } catch (error) {
        throw new Error(`Thread lookup failed: ${error.message}`);
      }
    });
    for (const messages of pages) messages.forEach((m) => add(m, "references"));

    // Downstream: replies that don't reference this message yet share its normalized subject.
    // Thunderbird's subject query is a substring match, so keep exact matches only; these are
    // heuristic, so they are labelled and junk is excluded.
    const norm = normalizeSubject(msg?.subject || "");
    if (norm) {
      let r;
      try {
        r = await collectMessages(() => messenger.messages.query({ subject: norm, junk: false }), Infinity);
      } catch (error) {
        throw new Error(`Thread subject lookup failed: ${error.message}`);
      }
      for (const m of r.messages) {
        if (normalizeSubject(m.subject || "").toLowerCase() === norm.toLowerCase()) add(m, "subject");
      }
    }

    thread.sort((a, b) => new Date(a.date) - new Date(b.date));
    return { thread, count: thread.length };
  }

  // Read message (default — must be AFTER all /messages/:id/* sub-routes)
  const msgMatch = path.match(/^\/messages\/(\d+)$/);
  if (msgMatch && method === "GET") {
    const msgId = parseInt(msgMatch[1]);
    const msg = await messenger.messages.get(msgId);
    if (!msg) return { error: "Message not found" };
    const full = await messenger.messages.getFull(msgId);
    // Default read: headers and text; the HTML is in /full (#53).
    return { ...formatMessage(msg), parts: readParts(full, { html: false }) };
  }

  // ─── Tags ───────────────────────────────────────────────────────

  if (path === "/tags" && method === "GET") {
    return await messenger.messages.listTags();
  }

  if (path === "/tags/create" && method === "POST") {
    const { key, tag, color } = body || {};
    await messenger.messages.createTag(key, tag, color);
    return { success: true, key, tag, color };
  }

  if (path === "/tags/update" && method === "POST") {
    const { key, tag, color } = body || {};
    requireNonEmptyString(key, "key");
    requireNonEmptyString(tag, "tag");
    if (color !== undefined) requireNonEmptyString(color, "color");
    assertProfileMutationAccess(access, canSee);
    const props = { tag, ...(color !== undefined ? { color } : {}) };
    // messages.tags.update (TB 121+) replaces the deprecated messages.updateTag.
    if (messenger.messages.tags?.update) await messenger.messages.tags.update(key, props);
    else await messenger.messages.updateTag(key, props);
    return { success: true, key, tag, ...(color !== undefined ? { color } : {}) };
  }

  if (path === "/tags/delete" && method === "POST") {
    const { key } = body || {};
    requireNonEmptyString(key, "key");
    assertProfileMutationAccess(access, canSee);
    if (messenger.messages.tags?.delete) await messenger.messages.tags.delete(key);
    else await messenger.messages.deleteTag(key);
    return { success: true, key };
  }

  // ─── Compose ────────────────────────────────────────────────────

  if (path === "/compose" && method === "POST") {
    const { to, cc, bcc, subject, body: msgBody, isHTML = false,
            identityId, send = false, draft = false, open = false,
            priority } = body;
    const attachmentFiles = decodeAttachments(body.attachments);
    const details = {};
    if (attachmentFiles.length) details.attachments = attachmentFiles.map((file) => ({ file }));
    if (to) details.to = Array.isArray(to) ? to : [to];
    if (cc) details.cc = Array.isArray(cc) ? cc : [cc];
    if (bcc) details.bcc = Array.isArray(bcc) ? bcc : [bcc];
    if (subject) details.subject = subject;
    if (isHTML) { details.isPlainText = false; details.body = msgBody; }
    else { details.isPlainText = true; details.plainTextBody = msgBody; }
    if (identityId) details.identityId = await resolveIdentityId(identityId, canSee);
    else if (access.accounts) details.identityId = await defaultVisibleIdentity(canSee);
    if (priority) details.priority = priority;
    const tab = await messenger.compose.beginNew(null, details);
    if (send) {
      await messenger.compose.sendMessage(tab.id, { mode: "sendNow" });
      return { success: true, action: "sent" };
    }
    if (open) {
      return { success: true, action: "draft_opened", tabId: tab.id };
    }
    // Default: save as draft and close
    await messenger.compose.saveMessage(tab.id, { mode: "draft" });
    await messenger.tabs.remove(tab.id);
    return { success: true, action: "draft_saved" };
  }

  // ─── Reply ──────────────────────────────────────────────────────

  if (path === "/reply" && method === "POST") {
    const { messageId, body: replyBody = "", replyAll = false, isHTML = false,
            send = false, draft = false, open = false } = body;
    if (!Number.isSafeInteger(messageId) || typeof replyBody !== "string") {
      throw invalidArgs("positive messageId and string body required");
    }
    const replyFiles = decodeAttachments(body.attachments); // validate before opening a tab
    const type = replyAll ? "replyToAll" : "replyToSender";
    // Open the native reply first so Thunderbird builds the quotation, then prepend our text.
    // Passing a body to beginReply replaces the whole body and drops the quote.
    const tab = await messenger.compose.beginReply(messageId, type, isHTML ? { isPlainText: false } : {});
    try {
      const original = await messenger.compose.getComposeDetails(tab.id);
      if (replyBody && !original.isPlainText) {
        let html;
        if (isHTML) {
          // Parse into a separate inert document and import the nodes (no innerHTML).
          const doc = new DOMParser().parseFromString("", "text/html");
          const intro = doc.createElement("div");
          const parsed = new DOMParser().parseFromString(replyBody, "text/html");
          for (const node of [...parsed.body.childNodes]) intro.append(doc.importNode(node, true));
          html = intro.outerHTML;
        } else {
          html = plainTextToHtml(replyBody);
        }
        await prependToComposeEditor(tab.id, html, false);
      } else if (replyBody) {
        await prependToComposeEditor(tab.id, replyBody + "\n\n", true);
      }
      for (const file of replyFiles) await messenger.compose.addAttachment(tab.id, { file });
    } catch (error) {
      throw new Error(`Reply tab ${tab.id} is open but preparation failed; inspect it before retrying: ${error.message}`);
    }
    if (send) {
      await messenger.compose.sendMessage(tab.id, { mode: "sendNow" });
      return { success: true, action: "sent" };
    }
    if (open) {
      return { success: true, action: "draft_opened", tabId: tab.id };
    }
    // Default: save as draft and close
    await messenger.compose.saveMessage(tab.id, { mode: "draft" });
    await messenger.tabs.remove(tab.id);
    return { success: true, action: "draft_saved" };
  }

  // ─── Forward ────────────────────────────────────────────────────

  if (path === "/forward" && method === "POST") {
    const { messageId, to, body: fwdBody,
            inline = false, send = false, draft = false, open = false } = body;
    if (fwdBody !== undefined && typeof fwdBody !== "string") throw invalidArgs("body must be a string");
    const forwardFiles = decodeAttachments(body.attachments); // validate before opening a tab
    const recipients = Array.isArray(to) ? to : [to];
    const tab = await messenger.compose.beginForward(
      messageId, inline ? "forwardInline" : "forwardAsAttachment",
      // No cc/bcc for inline: empty lists would wipe the identity's automatic CC/BCC.
      inline ? { to: recipients } : { to: recipients, isPlainText: true, plainTextBody: fwdBody || "" }
    );
    try {
      if (inline && fwdBody) {
        const { isPlainText } = await messenger.compose.getComposeDetails(tab.id);
        // Insert only the note; replacing the body can break native quoted images (#50).
        await prependToComposeEditor(tab.id, isPlainText ? fwdBody + "\n\n" : plainTextToHtml(fwdBody), isPlainText);
      }
      // Add files without replacing Thunderbird's native forwarding attachments.
      for (const file of forwardFiles) await messenger.compose.addAttachment(tab.id, { file });
    } catch (error) {
      throw new Error(`Forward tab ${tab.id} is open but preparation failed; inspect it before retrying: ${error.message}`);
    }
    if (send) {
      await messenger.compose.sendMessage(tab.id, { mode: "sendNow" });
      return { success: true, action: "sent" };
    }
    if (open) {
      return { success: true, action: "draft_opened", tabId: tab.id };
    }
    // Default: save as draft and close
    await messenger.compose.saveMessage(tab.id, { mode: "draft" });
    await messenger.tabs.remove(tab.id);
    return { success: true, action: "draft_saved" };
  }

  // ─── Stats (GET — legacy) ──────────────────────────────────────

  if (path === "/stats" && method === "GET") {
    const accounts = (await messenger.accounts.list(true)).filter((a) => canSee(a.id));
    const stats = [];
    for (const account of accounts) {
      const s = { id: account.id, name: account.name, type: account.type,
        email: account.identities?.[0]?.email || "unknown",
        identities: (account.identities || []).map((i) => ({ id: i.id, email: i.email, name: i.name })),
        folders: 0, unreadTotal: 0, messageTotal: 0 };
      if (account.rootFolder) await countFolder(account.rootFolder, s);
      stats.push(s);
    }
    return {
      totalAccounts: stats.length,
      totalUnread: stats.reduce((s, a) => s + a.unreadTotal, 0),
      totalMessages: stats.reduce((s, a) => s + a.messageTotal, 0),
      accounts: stats,
    };
  }

  // ─── Stats (POST — enhanced) ───────────────────────────────────

  if (path === "/stats" && method === "POST") {
    const accounts = (await messenger.accounts.list(true)).filter((a) => canSee(a.id));
    let accts = accounts;
    if (body && body.accountId) accts = accounts.filter((a) => a.id === body.accountId);
    const stats = [];
    for (const account of accts) {
      const s = { id: account.id, name: account.name, type: account.type,
        email: account.identities?.[0]?.email || "unknown",
        identities: (account.identities || []).map((i) => ({ id: i.id, email: i.email, name: i.name })),
        folders: 0, unreadTotal: 0, messageTotal: 0 };
      if (body && body.folders && account.rootFolder) {
        s.folderDetails = await flattenFolders(account.rootFolder);
      }
      if (account.rootFolder) await countFolder(account.rootFolder, s);
      stats.push(s);
    }
    return {
      totalAccounts: stats.length,
      totalUnread: stats.reduce((s, a) => s + a.unreadTotal, 0),
      totalMessages: stats.reduce((s, a) => s + a.messageTotal, 0),
      accounts: stats,
    };
  }

  // ─── Recent ─────────────────────────────────────────────────────

  if (path === "/recent" && method === "POST") {
    const { hours = 24, limit = 50, accountId, unreadOnly = false } = body || {};
    const since = new Date(Date.now() - hours * 60 * 60 * 1000);
    const result = await collectMessages(
      () => messenger.messages.query({ fromDate: since }), limit,
      { unreadOnly, accountId: accountId || null, accept: visibleMsg, compare: (a, b) => new Date(b.date) - new Date(a.date) }
    );
    result.since = since.toISOString();
    return result;
  }

  // ─── Contacts search (must be before /contacts/:id) ─────────────

  if (path === "/contacts/search" && method === "POST") {
    const { query, book, limit: contactLimit } = body || {};
    const books = await messenger.addressBooks.list();
    const all = [];
    for (const b of books) {
      if (book && b.id !== book && b.name !== book) continue;
      const contacts = await messenger.contacts.list(b.id);
      for (const c of contacts) {
        const name = c.properties?.DisplayName || "";
        const email = c.properties?.PrimaryEmail || "";
        if (query) {
          const q = query.toLowerCase();
          if (!name.toLowerCase().includes(q) && !email.toLowerCase().includes(q)) continue;
        }
        all.push({ id: c.id, name, email, book: b.name });
        if (contactLimit && all.length >= contactLimit) break;
      }
      if (contactLimit && all.length >= contactLimit) break;
    }
    return all;
  }

  // ─── Contacts list ──────────────────────────────────────────────

  if (path === "/contacts" && method === "GET") {
    const books = await messenger.addressBooks.list();
    const all = [];
    for (const book of books) {
      const contacts = await messenger.contacts.list(book.id);
      for (const c of contacts) {
        all.push({
          id: c.id, name: c.properties?.DisplayName || "",
          email: c.properties?.PrimaryEmail || "", book: book.name,
        });
      }
    }
    return all;
  }

  if (path === "/contacts/create" && method === "POST") {
    const { bookId, properties } = body || {};
    if (bookId !== undefined) requireNonEmptyString(bookId, "bookId");
    validateContactProperties(properties);
    assertProfileMutationAccess(access, canSee);
    const book = await resolveWritableAddressBook(bookId);
    const contactId = await messenger.contacts.create(book.id, properties);
    const contact = await messenger.contacts.get(contactId);
    return {
      success: true,
      bookId: book.id,
      contact: { id: contact.id, properties: contact.properties },
    };
  }

  if (path === "/contacts/update" && method === "POST") {
    const { contactId, properties } = body || {};
    requireNonEmptyString(contactId, "contactId");
    validateContactProperties(properties);
    assertProfileMutationAccess(access, canSee);
    let existing = null;
    try { existing = await messenger.contacts.get(contactId); } catch { /* treated as missing */ }
    if (!existing) throw Object.assign(new Error("Contact not found"), { code: "NOT_FOUND" });
    await messenger.contacts.update(contactId, properties);
    const contact = await messenger.contacts.get(contactId);
    return { success: true, contact: { id: contact.id, properties: contact.properties } };
  }

  if (path === "/contacts/delete" && method === "POST") {
    const { contactIds } = body || {};
    if (!Array.isArray(contactIds) || contactIds.length < 1 || contactIds.length > CONTACT_DELETE_LIMIT) {
      throw invalidArgs(`contactIds must contain between 1 and ${CONTACT_DELETE_LIMIT} IDs`);
    }
    contactIds.forEach((id) => requireNonEmptyString(id, "contactId"));
    if (new Set(contactIds).size !== contactIds.length) throw invalidArgs("contactIds must be unique");
    assertProfileMutationAccess(access, canSee);
    await mapWithIpcLimit(contactIds, (id) => messenger.contacts.delete(id));
    return { success: true, deleted: contactIds.length };
  }

  // ─── Contact by ID ─────────────────────────────────────────────

  const contactMatch = path.match(/^\/contacts\/([^/]+)$/);
  if (contactMatch && method === "GET") {
    const contactId = contactMatch[1];
    const contact = await messenger.contacts.get(contactId);
    return { id: contact.id, properties: contact.properties };
  }

  // ─── Sync ───────────────────────────────────────────────────────

  if (path === "/sync" && method === "POST") {
    // getSubFolders() only enumerates folders; there is no WebExtension API to trigger IMAP sync.
    throw new Error("Manual sync required: this connector cannot trigger IMAP sync; use Thunderbird's Get Messages command");
  }

  if (path === "/sync/status" && method === "POST") {
    const folder = await messenger.folders.get(body.folderId, false);
    const info = await messenger.folders.getFolderInfo(folder);
    return {
      folderId: folder.id, totalMessages: info.totalMessageCount,
      unread: info.unreadMessageCount, type: folder.type, name: folder.name,
    };
  }

  // ─── Bulk operations ───────────────────────────────────────────

  if (path === "/bulk/delete" && method === "POST") {
    const folder = await messenger.folders.get(body.folderId, false);
    const result = await collectMessages(() => messenger.messages.list(folder), body.limit ?? 100,
      { accept: bulkMessageFilter(body) });
    const filtered = result.messages;
    if (filtered.length > 0) {
      await messenger.messages.delete(filtered.map((m) => m.id), false);
    }
    return { success: true, deleted: filtered.length };
  }

  if (path === "/bulk/tag" && method === "POST") {
    const folder = await messenger.folders.get(body.folderId, false);
    const matches = bulkMessageFilter(body);
    // Skip already-tagged messages before the limit, or they would use up the batch.
    const result = await collectMessages(() => messenger.messages.list(folder), body.limit ?? 100,
      { accept: (msg) => matches(msg) && !(msg.tags || []).includes(body.tagKey) });
    const toTag = result.messages;
    await mapWithIpcLimit(toTag, (msg) =>
      messenger.messages.update(msg.id, { tags: [...(msg.tags || []), body.tagKey] })
    );
    return { success: true, tagged: toTag.length };
  }

  if (path === "/bulk/fetch" && method === "POST") {
    const folder = await messenger.folders.get(body.folderId, false);
    const result = await collectMessages(() => messenger.messages.list(folder), body.limit ?? 100);
    const fetched = await fetchRawAll(result.messages);
    return { success: true, fetched, total: result.messages.length };
  }

  // ─── Not found ─────────────────────────────────────────────────

  return { error: `Not found: ${method} ${path}` };
}

// ─── Helpers ────────────────────────────────────────────────────────

/**
 * ISO 8601 in the local time zone with an explicit offset, e.g. 2026-11-12T12:32:05+02:00.
 * Same instant as toISOString(), but readable as the user's wall-clock time.
 */
function toLocalIsoString(date) {
  const pad = (n) => String(Math.abs(n)).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.trunc(offset / 60))}:${pad(offset % 60)}`;
}

/**
 * Accept either an identity ID ("id2") or the identity's email address. Addresses are matched
 * case-insensitively; an address shared by several identities must be given as an ID.
 */
async function resolveIdentityId(value, canSee = () => true) {
  const visible = (await messenger.accounts.list(false)).filter((a) => canSee(a.id));
  if (typeof value !== "string" || !value.includes("@")) {
    // An identity ID must belong to a visible account.
    if (visible.some((a) => (a.identities || []).some((i) => i.id === value))) return value;
    throw Object.assign(new Error(`Identity not found: ${value}`), { code: "NOT_FOUND" });
  }
  const wanted = value.trim().toLowerCase();
  const matches = [];
  for (const account of visible) {
    for (const identity of account.identities || []) {
      if ((identity.email || "").toLowerCase() === wanted) matches.push(identity);
    }
  }
  if (matches.length === 1) return matches[0].id;
  if (matches.length === 0) {
    throw Object.assign(new Error(`No sender identity with address ${value}. List identities with \`tb identities\` or email_stats.`), { code: "NOT_FOUND" });
  }
  throw invalidArgs(`address ${value} belongs to several identities (${matches.map((i) => i.id).join(", ")}); pass the identity ID`);
}

/** With restricted access, never fall back to Thunderbird's default identity in a hidden account. */
async function defaultVisibleIdentity(canSee) {
  for (const account of await messenger.accounts.list(false)) {
    if (canSee(account.id) && account.identities?.length) return account.identities[0].id;
  }
  throw Object.assign(new Error("No sender identity in the accounts this add-on may use"), { code: "NOT_FOUND" });
}

function requireNonEmptyString(value, name) {
  if (typeof value !== "string" || !value.trim()) throw invalidArgs(`${name} must be a non-empty string`);
}

function validateContactProperties(properties) {
  if (!properties || typeof properties !== "object" || Array.isArray(properties) ||
      Object.keys(properties).length === 0) {
    throw invalidArgs("properties must be a non-empty object of contact string properties");
  }
  for (const [key, value] of Object.entries(properties)) {
    if (!key.trim() || typeof value !== "string") {
      throw invalidArgs("contact property names must be non-empty and values must be strings");
    }
  }
}

/**
 * AddressBookNode and ContactNode have no accountId, and message tags are also profile-wide.
 * Match the vendor's existing profile-wide contact/tag visibility, but fail closed when account
 * settings are invalid or select no accounts; Thunderbird offers no narrower mapping to canSee.
 */
function assertProfileMutationAccess(access, canSee) {
  if (access.mode === "invalid" ||
      (access.accounts && ![...access.accounts].some((accountId) => canSee(accountId)))) {
    throw Object.assign(new Error("No visible account is available for this profile-wide operation"), {
      code: "ACCESS_DENIED",
    });
  }
}

/** Thunderbird has no default-book getter: its first writable top-level book is the primary one. */
async function resolveWritableAddressBook(bookId) {
  const books = await messenger.addressBooks.list();
  const book = bookId === undefined
    ? books.find((candidate) => !candidate.readOnly)
    : books.find((candidate) => candidate.id === bookId);
  if (!book) {
    throw Object.assign(new Error(bookId === undefined ? "No writable address book found" : "Address book not found"), {
      code: "NOT_FOUND",
    });
  }
  if (book.readOnly) throw invalidArgs("address book is read-only");
  return book;
}

async function getVisibleFolder(folderId, canSee) {
  let folder = null;
  try { folder = await messenger.folders.get(folderId, false); } catch { /* treated as missing */ }
  if (!folder || !canSee(folder.accountId)) {
    throw Object.assign(new Error("Folder not found"), { code: "NOT_FOUND" });
  }
  return folder;
}

async function getVisibleMessage(messageId, canSee) {
  let msg = null;
  try { msg = await messenger.messages.get(messageId); } catch { /* treated as missing */ }
  if (!msg || !canSee(msg.folder?.accountId)) {
    throw Object.assign(new Error(`Message ${messageId} not found`), { code: "NOT_FOUND" });
  }
  return msg;
}

/**
 * Reject requests that address an account, folder or message outside the allowed accounts.
 * Covers path IDs (/accounts/:id, /messages/:id/...) and body fields used by every route.
 */
async function enforceAccountAccess(path, body, canSee) {
  const hidden = (what) => Object.assign(new Error(`${what} not found`), { code: "NOT_FOUND" });
  const acct = path.match(/^\/accounts\/([^/]+)/);
  if (acct && !canSee(decodeURIComponent(acct[1]))) throw hidden("Account");
  if (body?.accountId !== undefined && body.accountId !== null && !canSee(body.accountId)) throw hidden("Account");
  const ids = [];
  const pathMsg = path.match(/^\/messages\/(\d+)(?:\/|$)/);
  if (pathMsg) ids.push(Number(pathMsg[1]));
  if (body?.messageId !== undefined) ids.push(body.messageId);
  if (Array.isArray(body?.messageIds)) ids.push(...body.messageIds);
  for (const id of ids) {
    let msg = null;
    try { msg = await messenger.messages.get(id); } catch { /* treated as missing */ }
    if (!msg || !canSee(msg.folder?.accountId)) throw hidden(`Message ${id}`);
  }
  for (const key of ["folderId", "destinationFolderId", "parentFolderId"]) {
    if (body?.[key] === undefined || body[key] === null) continue;
    let folder = null;
    try { folder = await messenger.folders.get(body[key], false); } catch { /* treated as missing */ }
    if (!folder || !canSee(folder.accountId)) throw hidden("Folder");
  }
}

/**
 * Outgoing attachments from the CLI/MCP: [{ name, contentType, data (base64) }] → File[].
 * The clients only read files from the user's attachments folder; this re-checks shape and size.
 */
const MAX_OUTGOING_ATTACHMENTS = 20;
const MAX_OUTGOING_BYTES = 25 * 1024 * 1024;
function decodeAttachments(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || list.length > MAX_OUTGOING_ATTACHMENTS) {
    throw invalidArgs(`attachments must be a list of at most ${MAX_OUTGOING_ATTACHMENTS} files`);
  }
  let total = 0;
  return list.map((item) => {
    const { name, contentType, data } = item || {};
    if (typeof name !== "string" || !name || name.length > 255 || /[\/\\\x00-\x1f\x7f]/.test(name) ||
        typeof data !== "string" || data.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(data)) {
      throw invalidArgs("invalid attachment (needs a plain file name and base64 data)");
    }
    total += Math.floor(data.length / 4) * 3;
    if (total > MAX_OUTGOING_BYTES + 2) throw invalidArgs("attachments exceed 25 MiB in total");
    let binary;
    try { binary = atob(data); } catch { throw invalidArgs(`attachment ${name}: invalid base64`); }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const type = typeof contentType === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(contentType)
      ? contentType : "application/octet-stream";
    return new File([bytes], name, { type });
  });
}

function formatMessage(msg) {
  return {
    id: msg.id,
    date: msg.date?.toISOString(), // UTC ("Z")
    dateLocal: msg.date ? toLocalIsoString(msg.date) : undefined, // Thunderbird's local time, with offset
    author: msg.author,
    subject: msg.subject,
    read: msg.read,
    flagged: msg.flagged,
    junk: msg.junk,
    size: msg.size,
    tags: msg.tags || [],
    folder: msg.folder
      ? { accountId: msg.folder.accountId, path: msg.folder.path, name: msg.folder.name }
      : null,
    recipients: msg.recipients,
    ccList: msg.ccList,
    bccList: msg.bccList,
    headerMessageId: msg.headerMessageId,
  };
}

function extractParts(part, result = { text: "", html: "", attachments: [] }) {
  if (!part) return result;
  const ct = (part.contentType || "").toLowerCase();
  // A named or Content-Disposition: attachment part is an attachment even if it is text/*.
  const isAttachment = part.name ||
    part.headers?.["content-disposition"]?.some((value) => /^attachment\b/i.test(value));
  if (isAttachment && part.partName) {
    result.attachments.push({ name: part.name || "unnamed", contentType: ct,
      partName: part.partName, size: part.size });
    return result;
  }
  if (ct === "text/plain" && part.body) result.text += part.body;
  else if (ct === "text/html" && part.body) result.html += part.body;
  else if (part.name || (ct && !ct.startsWith("multipart/"))) {
    if (part.partName && ct !== "text/plain" && ct !== "text/html") {
      result.attachments.push({
        name: part.name || "unnamed", contentType: ct,
        partName: part.partName, size: part.size,
      });
    }
  }
  if (part.parts) for (const sub of part.parts) extractParts(sub, result);
  return result;
}

/**
 * Body parts for a read. HTML-only mail gets `text` from its HTML, with hidden content removed
 * (`textFromHtml: true`, #53). `html` is included only when asked for, or when that conversion
 * failed and the HTML is the only body left.
 */
function readParts(full, { html = true } = {}) {
  const parts = extractParts(full);
  let keepHtml = html;
  if (!parts.text.trim() && parts.html) {
    try {
      parts.text = htmlToText(parts.html);
      parts.textFromHtml = true;
    } catch (error) {
      console.error("[tb-ai] Could not convert the HTML body to text:", error.message);
      keepHtml = true;
    }
  }
  if (!keepHtml) delete parts.html;
  return parts;
}

async function flattenFolders(folder, depth = 0) {
  // Account roots are containers; Thunderbird rejects count requests for them.
  const info = folder.isRoot ? {} : await messenger.folders.getFolderInfo(folder);
  const result = [{
    id: folder.id, name: folder.name, path: folder.path,
    type: folder.type,
    unreadMessageCount: info.unreadMessageCount || 0,
    totalMessageCount: info.totalMessageCount || 0,
    depth,
  }];
  if (folder.subFolders) {
    for (const sub of folder.subFolders) {
      result.push(...await flattenFolders(sub, depth + 1));
    }
  }
  return result;
}

async function countFolder(folder, stats) {
  stats.folders++;
  const info = folder.isRoot ? {} : await messenger.folders.getFolderInfo(folder);
  stats.unreadTotal += info.unreadMessageCount || 0;
  stats.messageTotal += info.totalMessageCount || 0;
  if (folder.subFolders) {
    for (const sub of folder.subFolders) await countFolder(sub, stats);
  }
}

/**
 * Walk Thunderbird's paged message list, applying filters before offset/limit.
 * Without `compare`, stops at the first match past `limit` (proving hasMore) and aborts the
 * native list. With `compare`, collects every match, sorts, then pages.
 */
async function collectMessages(queryFn, limit, { unreadOnly = false, flaggedOnly = false, offset = 0,
  accountId = null, compare = null, accept = null } = {}) {
  if ((limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 0)) ||
      !Number.isSafeInteger(offset) || offset < 0) {
    throw invalidArgs("limit and offset must be nonnegative integers");
  }
  let page = await queryFn();
  const messages = [];
  let skipped = 0;
  let failed = false;
  try {
    while (page) {
      for (const msg of page.messages || []) {
        if (unreadOnly && msg.read) continue;
        if (flaggedOnly && !msg.flagged) continue;
        if (accountId && msg.folder?.accountId !== accountId) continue;
        if (accept && !accept(msg)) continue;
        if (!compare && skipped < offset) { skipped++; continue; }
        // One extra matching message proves more exist, even inside the final page.
        if (!compare && messages.length >= limit) {
          return { messages, total: messages.length, offset, hasMore: true };
        }
        messages.push(formatMessage(msg));
      }
      if (!page.id) break;
      page = await messenger.messages.continueList(page.id);
    }
    if (compare) messages.sort(compare);
    const selected = compare ? messages.slice(offset, offset + limit) : messages;
    return { messages: selected, total: selected.length, offset,
      hasMore: !!compare && messages.length > offset + limit };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    // Release Thunderbird's list if we stopped early or failed mid-way.
    if (page?.id) {
      try {
        await messenger.messages.abortList(page.id);
      } catch (error) {
        if (!failed) throw error;
        console.error("[tb-ai] Failed to abort message list after pagination error:", error.message);
      }
    }
  }
}

/**
 * messages.query matches the address part of `author` and `recipients` only in full, so a domain
 * or a piece of an address ("ebay.com", "@ebay.com", "billing@") finds nothing (#52). Anything
 * that is not a full address is therefore matched here, as a case-insensitive substring of the
 * header, and the lowercased value is returned. Returns null for values Thunderbird matches
 * itself: a full address, "Name <address>", or a ";" list of them.
 */
function partialAddress(value) {
  const v = value.trim();
  const address = "[^\\s@<>;,]+@[^\\s@<>;,]+";
  if (new RegExp(`^${address}$`).test(v) || new RegExp(`^[^<>]*<${address}>$`).test(v)) return null;
  if (v.includes(";")) return null;
  return v.toLowerCase();
}

/** Predicate for bulk filters (olderThan days, from substring, subject substring, subjectPattern regex). */
function bulkMessageFilter(filters) {
  if (filters.olderThan !== undefined &&
      (!Number.isSafeInteger(filters.olderThan) || filters.olderThan < 0)) {
    throw invalidArgs("olderThan must be a nonnegative integer");
  }
  const cutoff = filters.olderThan === undefined ? null : Date.now() - filters.olderThan * 86400000;
  const from = filters.from?.toLowerCase();
  const subject = filters.subject?.toLowerCase();
  const pattern = filters.subjectPattern === undefined ? null : new RegExp(filters.subjectPattern, "i");
  return (msg) => (cutoff === null || new Date(msg.date).getTime() < cutoff) &&
    (!from || (msg.author || "").toLowerCase().includes(from)) &&
    (!subject || (msg.subject || "").toLowerCase().includes(subject)) &&
    (!pattern || pattern.test(msg.subject || ""));
}

function invalidArgs(message) {
  return Object.assign(new Error(`INVALID_ARGS: ${message}`), { code: "INVALID_ARGS" });
}

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_SIZE) {
    binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK_SIZE));
  }
  return btoa(binary);
}

/** Force-download each message; resolves to how many succeeded. */
async function fetchRawAll(messages) {
  const results = await mapWithIpcLimit(messages, async (msg) => {
    try {
      await messenger.messages.getRaw(msg.id);
      return true;
    } catch {
      return false;
    }
  });
  return results.filter(Boolean).length;
}

/**
 * Map items through an async fn, preserving order, with at most IPC_CONCURRENCY calls in
 * flight across every concurrent request so bulk work can't flood Thunderbird.
 */
function mapWithIpcLimit(items, fn) {
  return Promise.all(items.map((item) => new Promise((resolve, reject) => {
    ipcQueue.push({ run: () => fn(item), resolve, reject });
    drainIpcQueue();
  })));
}

function drainIpcQueue() {
  while (ipcInFlight < IPC_CONCURRENCY && ipcQueue.length > 0) {
    const { run, resolve, reject } = ipcQueue.shift();
    ipcInFlight++;
    Promise.resolve()
      .then(run)
      .then(resolve, reject)
      .finally(() => {
        ipcInFlight--;
        drainIpcQueue();
      });
  }
}
