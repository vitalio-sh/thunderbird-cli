// Options page: per-account access (#18) and the send block. Uses DOM APIs only (no innerHTML).

async function render() {
  const access = await loadAccountAccess();
  const accounts = await messenger.accounts.list(false);
  const mode = access.mode === "all" ? "all" : "selected";
  document.querySelector(`input[name=mode][value=${mode}]`).checked = true;
  const box = document.getElementById("accounts");
  box.replaceChildren();
  for (const account of accounts) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = account.id;
    input.checked = access.accounts ? access.accounts.has(account.id) : true;
    const email = account.identities?.[0]?.email;
    label.append(input, ` ${account.name}${email && email !== account.name ? ` (${email})` : ""}`);
    box.append(label);
  }
  document.getElementById("allowSend").checked = (await loadSendPolicy()).allowSend;
  const stored = await messenger.storage.local.get(WS_TOKEN_KEY);
  document.getElementById("pairingState").textContent =
    stored[WS_TOKEN_KEY] === undefined ? "No pairing key saved." : "A pairing key is saved.";
  if (access.mode === "invalid") {
    setStatus("The saved setting was unreadable, so all accounts were blocked. Choose and save again.");
  }
  syncDisabled();
}

function syncDisabled() {
  const all = document.querySelector("input[name=mode][value=all]").checked;
  for (const input of document.querySelectorAll("#accounts input")) input.disabled = all;
}

function setStatus(text) {
  document.getElementById("status").textContent = text;
}

async function save() {
  const all = document.querySelector("input[name=mode][value=all]").checked;
  let value;
  if (all) {
    value = { mode: "all" };
  } else {
    const accounts = [...document.querySelectorAll("#accounts input:checked")].map((i) => i.value);
    if (accounts.length === 0) {
      setStatus("Check at least one account, or choose All accounts.");
      return;
    }
    value = { mode: "selected", accounts };
  }
  const field = document.getElementById("pairing");
  const token = field.value;
  const remove = document.getElementById("unpair");
  if (token && (remove.checked || !/^[0-9a-f]{64}$/.test(token))) {
    setStatus("Enter a 64-character lowercase hex key or select Remove pairing, not both.");
    return;
  }
  await messenger.storage.local.set({
    ...(token ? { [WS_TOKEN_KEY]: token } : {}),
    [ACCOUNT_ACCESS_KEY]: value,
    [SEND_POLICY_KEY]: { allowSend: document.getElementById("allowSend").checked },
  });
  if (remove.checked) await messenger.storage.local.remove(WS_TOKEN_KEY);
  if (token || remove.checked) {
    field.value = "";
    remove.checked = false;
    document.getElementById("pairingState").textContent = token ? "A pairing key is saved." : "No pairing key saved.";
    setStatus("Saved. Restart Thunderbird and the bridge to apply pairing changes.");
  } else {
    setStatus("Saved. Applies to the next request.");
  }
}

document.addEventListener("change", (e) => { if (e.target.name === "mode") syncDisabled(); });
document.getElementById("save").addEventListener("click", () => save().catch((e) => setStatus(`Error: ${e.message}`)));
render().catch((e) => setStatus(`Error: ${e.message}`));
