/**
 * MCP tool definitions for thunderbird-cli.
 *
 * Each tool has:
 *   - name: tool identifier exposed to MCP clients
 *   - description: what the tool does (read by the LLM)
 *   - inputSchema: JSON Schema for arguments
 *   - handler: async (args, api) => result — calls bridge HTTP API
 *
 * `api` is injected by the server: api(method, path, body?) → response
 */

import { parseRelativeDate } from "./client.js";
import { attachDir, listAttachable, loadAttachments } from "./attachments.js";

/**
 * `inputSchema` documents the argument types but nothing enforces them — the
 * values arrive from a model, through whichever MCP client is in use. Anything
 * spliced into a request path therefore gets checked here.
 *
 * A string such as "1/../../compose" would otherwise be normalised by fetch()
 * into a path the caller never named.
 */
function msgId(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw Object.assign(new Error(`Invalid message ID: ${JSON.stringify(value)}`), {
      code: "INVALID_ARGS",
    });
  }
  return n;
}

/** Account IDs are opaque Thunderbird strings — keep them inside one segment. */
function pathSegment(value, label) {
  const s = String(value ?? "");
  if (!s || s.includes("/") || s.includes("\\") || s === "." || s === "..") {
    throw Object.assign(new Error(`Invalid ${label}: ${JSON.stringify(value)}`), {
      code: "INVALID_ARGS",
    });
  }
  return encodeURIComponent(s);
}

/** Fields of a message summary, as returned by search, list, thread and read. */
const MESSAGE_FIELDS = ["id", "date", "dateLocal", "author", "subject", "read", "flagged", "junk",
  "size", "tags", "folder", "recipients", "ccList", "bccList", "headerMessageId"];

const fieldsSchema = {
  type: "array",
  items: { type: "string", enum: MESSAGE_FIELDS },
  uniqueItems: true,
  description:
    "Return only these fields for each message (id is always included), e.g. [\"dateLocal\", \"author\", \"subject\"]. Cuts the response size.",
};

/**
 * Keeps message lists small (#53): empty lists and null values are left out, so is `folder`
 * when the caller already named the folder, and with `fields` only those header fields remain.
 * Keys that are not header fields (`threadMatch`, `parts`, `error`) always stay.
 */
function leanMessage(msg, { fields, dropFolder = false } = {}) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return msg;
  const out = {};
  for (const [key, value] of Object.entries(msg)) {
    if (fields && key !== "id" && MESSAGE_FIELDS.includes(key) && !fields.includes(key)) continue;
    if (value === null || value === undefined || (Array.isArray(value) && value.length === 0)) continue;
    if (key === "folder" && dropFolder && !fields?.includes("folder")) continue;
    out[key] = value;
  }
  return out;
}

function leanList(result, key, options) {
  if (!result || !Array.isArray(result[key])) return result;
  return { ...result, [key]: result[key].map((msg) => leanMessage(msg, options)) };
}

export const tools = [
  // ─── 1. Stats ──────────────────────────────────────────────────
  {
    name: "email_stats",
    description:
      "Get an overview of all email accounts: total accounts, unread counts, message totals, and each account's sender identities (id, email, name) for email_compose `from`. Optionally filter to a single account or include per-folder breakdown. Message dates: `date` is UTC, `dateLocal` is the user's local time.",
    inputSchema: {
      type: "object",
      properties: {
        accountId: {
          type: "string",
          description: "Optional: limit stats to a specific account ID",
        },
        includeFolders: {
          type: "boolean",
          description: "Include per-folder breakdown",
          default: false,
        },
      },
    },
    handler: async (args, api) => {
      if (args.accountId || args.includeFolders) {
        return await api("POST", "/stats", {
          accountId: args.accountId,
          folders: args.includeFolders,
        });
      }
      return await api("GET", "/stats");
    },
  },

  // ─── 2. Search ─────────────────────────────────────────────────
  {
    name: "email_search",
    description:
      "Search for emails across all accounts, newest first. Supports filters by sender, recipient, subject, date range, attachments, tags. Excludes junk by default. Use fields to cut the response size.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Full-text search query. Optional when at least one filter is given",
        },
        searchMode: {
          type: "string",
          enum: ["fulltext", "body"],
          description:
            "fulltext (default): Thunderbird's search index over subject, body and author — fast on large mailboxes, needs Global Search enabled in Thunderbird. body: scans message bodies directly — slow, may time out on big folders.",
        },
        accountId: { type: "string", description: "Limit to specific account" },
        folderId: { type: "string", description: "Limit to specific folder" },
        from: {
          type: "string",
          description:
            "Filter by sender: a full address, or any part of the name or address, such as a domain ('ebay.com', '@ebay.com'). Anything but a full address is matched by the add-on and is slower on big mailboxes; add folderId or since to narrow it.",
        },
        to: {
          type: "string",
          description: "Filter by recipient (To, Cc or Bcc). Same matching as from",
        },
        subject: { type: "string", description: "Filter by subject substring" },
        unread: { type: "boolean", description: "Unread only" },
        flagged: { type: "boolean", description: "Flagged/starred only" },
        tag: { type: "string", description: "Filter by tag key (e.g. $label1)" },
        since: {
          type: "string",
          description:
            "Start date (ISO 8601 or relative: '7d', '2w', '3m', '1y', 'today', 'yesterday')",
        },
        until: { type: "string", description: "End date (ISO or relative)" },
        hasAttachment: { type: "boolean", description: "Only with attachments" },
        sizeMin: { type: "integer", minimum: 0, description: "Minimum message size in bytes" },
        sizeMax: { type: "integer", minimum: 0, description: "Maximum message size in bytes" },
        includeJunk: {
          type: "boolean",
          description: "Include junk messages (default: false)",
        },
        limit: { type: "integer", minimum: 0, description: "Max results", default: 25 },
        fields: fieldsSchema,
      },
    },
    handler: async (args, api) => {
      const query = args.query?.trim();
      const hasFilter = [
        "accountId", "folderId", "from", "to", "subject", "unread", "flagged",
        "tag", "since", "until", "hasAttachment", "sizeMin", "sizeMax",
      ].some((key) => args[key] !== undefined && args[key] !== null && args[key] !== "" && args[key] !== false);
      if (!query && !hasFilter) {
        throw Object.assign(
          new Error("email_search requires a query or at least one filter"),
          { code: "INVALID_ARGS" }
        );
      }
      const body = { limit: args.limit ?? 25 };
      if (query) body.query = query;
      if (args.searchMode) body.searchMode = args.searchMode;
      if (args.accountId) body.accountId = args.accountId;
      if (args.folderId) body.folderId = args.folderId;
      if (args.from) body.fromAddress = args.from;
      if (args.to) body.toAddress = args.to;
      if (args.subject) body.subject = args.subject;
      if (args.unread) body.unreadOnly = true;
      if (args.flagged) body.flagged = true;
      if (args.tag) body.tag = args.tag;
      if (args.since) body.fromDate = parseRelativeDate(args.since);
      if (args.until) body.toDate = parseRelativeDate(args.until);
      if (args.hasAttachment) body.hasAttachment = true;
      if (args.sizeMin != null) body.sizeMin = args.sizeMin;
      if (args.sizeMax != null) body.sizeMax = args.sizeMax;
      if (args.includeJunk) body.includeJunk = true;
      try {
        const result = await api("POST", "/messages/search", body);
        return leanList(result, "messages", { fields: args.fields, dropFolder: !!args.folderId });
      } catch (err) {
        if (err.code === "TIMEOUT") {
          err.message =
            "Search timed out before finishing — results are UNKNOWN, not empty. Narrow it with since/until or folderId, or use searchMode \"fulltext\".";
        }
        throw err;
      }
    },
  },

  // ─── 3. List ───────────────────────────────────────────────────
  {
    name: "email_list",
    description:
      "List messages in a specific folder. Use email_folders first to get folder IDs. Supports pagination and sorting.",
    inputSchema: {
      type: "object",
      properties: {
        folderId: {
          type: "string",
          description: "Folder ID (e.g. 'account1://INBOX')",
        },
        unread: { type: "boolean", description: "Unread only" },
        flagged: { type: "boolean", description: "Flagged only" },
        offset: { type: "integer", minimum: 0, description: "Skip first N (pagination)" },
        sort: {
          type: "string",
          enum: ["date", "from", "subject", "size"],
          description: "Sort field",
        },
        sortOrder: {
          type: "string",
          enum: ["asc", "desc"],
          description: "Sort direction",
        },
        limit: { type: "integer", minimum: 0, description: "Max results", default: 25 },
        fields: fieldsSchema,
      },
      required: ["folderId"],
    },
    handler: async (args, api) => {
      const body = { folderId: args.folderId, limit: args.limit ?? 25 };
      if (args.unread) body.unreadOnly = true;
      if (args.flagged) body.flagged = true;
      if (args.offset) body.offset = args.offset;
      if (args.sort) body.sort = args.sort;
      if (args.sortOrder) body.sortOrder = args.sortOrder;
      const result = await api("POST", "/messages/list", body);
      return leanList(result, "messages", { fields: args.fields, dropFolder: true });
    },
  },

  // ─── 4. Read ───────────────────────────────────────────────────
  {
    name: "email_read",
    description:
      "Read a specific email message. Modes: 'default' (headers + text body; for HTML-only mail the text is converted from the HTML with hidden content removed, marked textFromHtml), 'headers' (cheapest), 'full' (adds the HTML), 'raw' (RFC822). Use maxBody to truncate long messages.",
    inputSchema: {
      type: "object",
      properties: {
        messageId: {
          type: "integer",
          minimum: 1,
          description: "Thunderbird internal message ID",
        },
        mode: {
          type: "string",
          enum: ["default", "headers", "full", "raw", "check-download"],
          description: "Read mode",
          default: "default",
        },
        maxBody: {
          type: "integer",
          minimum: 0,
          description: "Truncate each body representation (text, HTML, raw) to N characters; 0 = no limit",
        },
      },
      required: ["messageId"],
    },
    handler: async (args, api) => {
      const id = msgId(args.messageId);
      const mode = args.mode || "default";
      let result;
      if (mode === "raw") result = await api("GET", `/messages/${id}/raw`);
      else if (mode === "headers") result = await api("GET", `/messages/${id}/headers`);
      else if (mode === "full") result = await api("GET", `/messages/${id}/full`);
      else if (mode === "check-download")
        result = await api("GET", `/messages/${id}/check-download`);
      else result = await api("GET", `/messages/${id}`);

      // Default mode is headers + text. An older add-on also sends the HTML: drop it unless it is
      // the only body there is.
      if (mode === "default" && result?.parts && typeof result.parts === "object" &&
          "html" in result.parts && (result.parts.text || "").trim()) {
        const { html, ...rest } = result.parts;
        result = { ...result, parts: rest };
      }
      if (mode === "default" || mode === "full" || mode === "headers") result = leanMessage(result);

      // Apply maxBody truncation
      const max = args.maxBody;
      if (max > 0) {
        const cut = (v) => v.slice(0, max) + "\n...[truncated]";
        if (typeof result?.parts?.text === "string" && result.parts.text.length > max) {
          result.parts.text = cut(result.parts.text);
          result.parts.textTruncated = true;
        }
        if (typeof result?.parts?.html === "string" && result.parts.html.length > max) {
          result.parts.html = cut(result.parts.html);
          result.parts.htmlTruncated = true;
        }
        if (typeof result?.raw === "string" && result.raw.length > max) {
          result.raw = cut(result.raw);
          result.rawTruncated = true;
        }
      }
      return result;
    },
  },

  // ─── 5. Thread ─────────────────────────────────────────────────
  {
    name: "email_thread",
    description:
      "Get the full conversation thread for a message — all related messages sorted chronologically, resolved across accounts via References/In-Reply-To headers.",
    inputSchema: {
      type: "object",
      properties: {
        messageId: { type: "integer", minimum: 1, description: "Message ID" },
        fields: fieldsSchema,
      },
      required: ["messageId"],
    },
    handler: async (args, api) => {
      const result = await api("GET", `/messages/${msgId(args.messageId)}/thread`);
      return leanList(result, "thread", { fields: args.fields });
    },
  },

  // ─── 6. Compose ────────────────────────────────────────────────
  {
    name: "email_compose",
    description:
      "Compose a new email. Default mode is 'draft' (saved to Drafts folder, not sent). Use mode='send' to send immediately, mode='open' to open in Thunderbird's compose window for human review. ALWAYS prefer draft mode unless the human explicitly asked to send.",
    inputSchema: {
      type: "object",
      properties: {
        to: {
          type: "string",
          description: "Recipient(s), comma-separated for multiple",
        },
        cc: { type: "string", description: "CC recipients" },
        bcc: { type: "string", description: "BCC recipients" },
        subject: { type: "string", description: "Subject line" },
        body: { type: "string", description: "Message body (plain text)" },
        html: {
          type: "boolean",
          description: "Treat body as HTML",
          default: false,
        },
        from: {
          type: "string",
          description:
            "Sender: an identity's email address (e.g. me@example.org) or its identity ID. email_stats lists each account's identities (id, email, name).",
        },
        priority: {
          type: "string",
          enum: ["highest", "high", "normal", "low", "lowest"],
        },
        attachments: {
          type: "array",
          maxItems: 20,
          items: { type: "string", pattern: "^[^./\\\\][^/\\\\]*$" },
          description:
            "File NAMES (not paths) from the user's attachments folder (TB_ATTACH_DIR, default ~/thunderbird-cli-attachments). Use email_attachments operation 'available' to see them. Only files the user placed there can be attached; never ask for other paths.",
        },
        mode: {
          type: "string",
          enum: ["draft", "open", "send"],
          description: "draft (default, saves silently), open (compose window for the user), send (only if the user allowed direct sending in the add-on options; otherwise SEND_DISABLED, then save a draft instead)",
          default: "draft",
        },
      },
      required: ["to", "body"],
    },
    handler: async (args, api) => {
      const payload = {
        to: args.to,
        subject: args.subject || "",
        body: args.body,
        isHTML: args.html || false,
      };
      if (args.cc) payload.cc = args.cc;
      if (args.bcc) payload.bcc = args.bcc;
      if (args.from) payload.identityId = args.from;
      if (args.priority) payload.priority = args.priority;
      const attachments = loadAttachments(args.attachments);
      if (attachments) payload.attachments = attachments;
      const mode = args.mode || "draft";
      if (mode === "send") payload.send = true;
      else if (mode === "open") payload.open = true;
      else payload.draft = true;
      return await api("POST", "/compose", payload);
    },
  },

  // ─── 7. Reply ──────────────────────────────────────────────────
  {
    name: "email_reply",
    description:
      "Reply to a message. Default mode is 'draft'. Use mode='send' for immediate send. Set replyAll=true to reply to all recipients.",
    inputSchema: {
      type: "object",
      properties: {
        messageId: { type: "integer", minimum: 1, description: "Message ID to reply to" },
        body: { type: "string", description: "Reply body" },
        replyAll: { type: "boolean", description: "Reply to all recipients" },
        attachments: {
          type: "array",
          maxItems: 20,
          items: { type: "string", pattern: "^[^./\\\\][^/\\\\]*$" },
          description:
            "File NAMES (not paths) from the user's attachments folder (TB_ATTACH_DIR, default ~/thunderbird-cli-attachments). Use email_attachments operation 'available' to see them. Only files the user placed there can be attached; never ask for other paths.",
        },
        mode: {
          type: "string",
          enum: ["draft", "open", "send"],
          description: "draft (default, saves silently), open (compose window for the user), send (only if the user allowed direct sending in the add-on options; otherwise SEND_DISABLED, then save a draft instead)",
          default: "draft",
        },
      },
      required: ["messageId", "body"],
    },
    handler: async (args, api) => {
      const payload = {
        messageId: args.messageId,
        body: args.body,
        replyAll: args.replyAll || false,
      };
      const attachments = loadAttachments(args.attachments);
      if (attachments) payload.attachments = attachments;
      const mode = args.mode || "draft";
      if (mode === "send") payload.send = true;
      else if (mode === "open") payload.open = true;
      else payload.draft = true;
      return await api("POST", "/reply", payload);
    },
  },

  // ─── 8. Forward ────────────────────────────────────────────────
  {
    name: "email_forward",
    description:
      "Forward a message to a new recipient. Default mode is 'draft' for human review.",
    inputSchema: {
      type: "object",
      properties: {
        messageId: { type: "integer", minimum: 1, description: "Message ID to forward" },
        to: { type: "string", description: "Recipient address" },
        body: { type: "string", description: "Optional additional text" },
        inline: { type: "boolean", default: false, description: "Forward inline, preserving Thunderbird's quotation and attachments. Default: forward as an attached message." },
        attachments: {
          type: "array",
          maxItems: 20,
          items: { type: "string", pattern: "^[^./\\\\][^/\\\\]*$" },
          description:
            "File NAMES (not paths) from the user's attachments folder (TB_ATTACH_DIR, default ~/thunderbird-cli-attachments). Use email_attachments operation 'available' to see them. Only files the user placed there can be attached; never ask for other paths.",
        },
        mode: {
          type: "string",
          enum: ["draft", "open", "send"],
          description: "draft (default, saves silently), open (compose window for the user), send (only if the user allowed direct sending in the add-on options; otherwise SEND_DISABLED, then save a draft instead)",
          default: "draft",
        },
      },
      required: ["messageId", "to"],
    },
    handler: async (args, api) => {
      const payload = {
        messageId: args.messageId,
        to: args.to,
        body: args.body || "",
      };
      const attachments = loadAttachments(args.attachments);
      if (attachments) payload.attachments = attachments;
      const mode = args.mode || "draft";
      if (mode === "send") payload.send = true;
      else if (mode === "open") payload.open = true;
      else payload.draft = true;
      if (args.inline !== undefined) payload.inline = args.inline;
      return await api("POST", "/forward", payload);
    },
  },

  // ─── 9. Mark ───────────────────────────────────────────────────
  {
    name: "email_mark",
    description:
      "Update message flags and tags: read/unread, flagged/unflagged, junk/not-junk, and IMAP tag keywords (e.g. $label1). Accepts an array of IDs for batch operations. Use addTags/removeTags to change tags without touching the others; `tags` replaces the whole set.",
    inputSchema: {
      type: "object",
      properties: {
        messageIds: {
          type: "array",
          items: { type: "integer", minimum: 1 },
          description: "Message IDs",
        },
        read: { type: "boolean", description: "Mark as read (true) or unread (false)" },
        flagged: { type: "boolean", description: "Flag (true) or unflag (false)" },
        junk: { type: "boolean", description: "Mark junk (true) or not-junk (false)" },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Replace all tags with exactly these tag keys (use [] to clear). Cannot be combined with addTags/removeTags",
        },
        addTags: {
          type: "array",
          items: { type: "string" },
          description: "Tag keys to add, keeping existing tags (see the tags list from email_stats / tb tags)",
        },
        removeTags: {
          type: "array",
          items: { type: "string" },
          description: "Tag keys to remove, keeping the others",
        },
      },
      required: ["messageIds"],
    },
    handler: async (args, api) => {
      const editsTags = args.addTags?.length || args.removeTags?.length;
      if (args.tags && editsTags) {
        throw Object.assign(new Error("Use either tags (replace) or addTags/removeTags, not both"), {
          code: "INVALID_ARGS",
        });
      }
      const props = {};
      if (args.read !== undefined) props.read = args.read;
      if (args.flagged !== undefined) props.flagged = args.flagged;
      if (args.junk !== undefined) props.junk = args.junk;
      if (args.tags) props.tags = [...new Set(args.tags)];
      const results = [];
      for (const id of args.messageIds) {
        const update = { messageId: id, ...props };
        if (editsTags) {
          const current = (await api("GET", `/messages/${id}/headers`)).tags || [];
          const removed = new Set(args.removeTags || []);
          update.tags = [...new Set([...current, ...(args.addTags || [])])].filter((t) => !removed.has(t));
        }
        results.push(await api("POST", "/messages/update", update));
      }
      return { success: true, updated: results.length };
    },
  },

  // ─── 10. Archive / Move / Delete ───────────────────────────────
  {
    name: "email_archive",
    description:
      "Archive, move, or delete messages. Operations: 'archive' (move to archive folder), 'move' (to specific folder), 'delete' (to trash). Permanent delete requires confirm=true.",
    inputSchema: {
      type: "object",
      properties: {
        messageIds: {
          type: "array",
          items: { type: "integer", minimum: 1 },
          description: "Message IDs",
        },
        operation: {
          type: "string",
          enum: ["archive", "move", "delete"],
          description: "Operation type",
        },
        destinationFolderId: {
          type: "string",
          description: "Required for 'move' operation",
        },
        permanent: {
          type: "boolean",
          description: "For delete: skip trash (requires confirm)",
        },
        confirm: {
          type: "boolean",
          description: "Required for permanent delete",
        },
      },
      required: ["messageIds", "operation"],
    },
    handler: async (args, api) => {
      if (args.operation === "archive") {
        return await api("POST", "/messages/archive", { messageIds: args.messageIds });
      }
      if (args.operation === "move") {
        if (!args.destinationFolderId) {
          return { error: "destinationFolderId required for move" };
        }
        return await api("POST", "/messages/move", {
          messageIds: args.messageIds,
          destinationFolderId: args.destinationFolderId,
        });
      }
      if (args.operation === "delete") {
        if (args.permanent && !args.confirm) {
          return { error: "Permanent delete requires confirm=true" };
        }
        return await api("POST", "/messages/delete", {
          messageIds: args.messageIds,
          permanent: args.permanent || false,
        });
      }
      return { error: `Unknown operation: ${args.operation}` };
    },
  },

  // ─── 11. Attachments ───────────────────────────────────────────
  {
    name: "email_attachments",
    description:
      "Attachments. 'list' returns a message's attachment metadata; 'download' returns base64 file data (partName from list). 'available' lists the files in the user's attachments folder that email_compose/reply/forward can attach (by name).",
    inputSchema: {
      type: "object",
      properties: {
        messageId: { type: "integer", minimum: 1, description: "Message ID" },
        operation: {
          type: "string",
          enum: ["list", "download", "available"],
          description: "list / download a message's attachments, or 'available' outgoing files",
        },
        partName: {
          type: "string",
          description: "Required for download — get from list operation",
        },
      },
      required: ["operation"],
    },
    handler: async (args, api) => {
      if (args.operation === "available") {
        return { folder: attachDir(), files: listAttachable() };
      }
      if (args.operation === "list") {
        return await api("GET", `/messages/${msgId(args.messageId)}/attachments`);
      }
      if (args.operation === "download") {
        if (!args.partName) return { error: "partName required for download" };
        return await api("POST", `/messages/${msgId(args.messageId)}/attachment`, {
          partName: args.partName,
        });
      }
      return { error: `Unknown operation: ${args.operation}` };
    },
  },

  // ─── 12. Folders ───────────────────────────────────────────────
  {
    name: "email_folders",
    description:
      "List folders for an account or get folder info with message counts. Operations: 'list' (folders for account), 'all' (across all accounts), 'info' (one folder). 'sync' is unsupported (the WebExtension API cannot trigger IMAP sync) and returns an error; ask the user to use Thunderbird's Get Messages.",
    inputSchema: {
      type: "object",
      properties: {
        operation: {
          type: "string",
          enum: ["list", "all", "info", "sync"],
          description: "Operation type",
        },
        accountId: {
          type: "string",
          description: "Required for 'list' operation",
        },
        folderId: {
          type: "string",
          description: "Required for 'info' and 'sync' operations",
        },
      },
      required: ["operation"],
    },
    handler: async (args, api) => {
      if (args.operation === "list") {
        if (!args.accountId) return { error: "accountId required for list" };
        return await api("GET", `/accounts/${pathSegment(args.accountId, "accountId")}/folders`);
      }
      if (args.operation === "all") {
        const accounts = await api("GET", "/accounts");
        const all = [];
        for (const acct of accounts) {
          const folders = await api("GET", `/accounts/${pathSegment(acct.id, "accountId")}/folders`);
          for (const f of folders) all.push({ ...f, accountId: acct.id });
        }
        return all;
      }
      if (args.operation === "info") {
        if (!args.folderId) return { error: "folderId required for info" };
        return await api("POST", "/folders/info", { folderId: args.folderId });
      }
      if (args.operation === "sync") {
        if (args.folderId) return await api("POST", "/sync", { folderId: args.folderId });
        return await api("POST", "/sync", { all: true });
      }
      return { error: `Unknown operation: ${args.operation}` };
    },
  },

  // ─── 13. Contacts ──────────────────────────────────────────────
  {
    name: "email_contacts",
    description:
      "Read the Thunderbird address books (read-only). 'search' matches name or email (case-insensitive substring), 'list' returns contacts without filtering, both as {id, name, email, book}; 'get' returns every stored property of one contact. Use it to resolve a person's address before email_compose.",
    inputSchema: {
      type: "object",
      properties: {
        operation: {
          type: "string",
          enum: ["list", "search", "get"],
          description: "list / search contacts, or get one by contactId",
        },
        query: { type: "string", description: "Required for 'search': part of a name or email address" },
        book: { type: "string", description: "Only this address book (ID or name)" },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Max contacts for list/search (default 50)" },
        contactId: { type: "string", description: "Required for 'get' — from list or search" },
      },
      required: ["operation"],
    },
    handler: async (args, api) => {
      if (args.operation === "list" || args.operation === "search") {
        if (args.operation === "search" && !args.query) return { error: "query required for search" };
        const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 500) : 50;
        const body = { limit };
        if (args.operation === "search") body.query = String(args.query);
        if (args.book) body.book = String(args.book);
        return await api("POST", "/contacts/search", body);
      }
      if (args.operation === "get") {
        if (!args.contactId) return { error: "contactId required for get" };
        return await api("GET", `/contacts/${pathSegment(args.contactId, "contactId")}`);
      }
      return { error: `Unknown operation: ${args.operation}` };
    },
  },
];
