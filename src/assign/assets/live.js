const main = document.getElementById("main");
const endpoint = main?.dataset.live;
if (endpoint) connect(endpoint);

function connect(endpoint) {
  const notice = (role, text) => {
    const node = document.createElement("aside");
    node.setAttribute("role", role);
    node.textContent = text;
    main.prepend(node);
    return node;
  };
  try {
    const saved = sessionStorage.getItem("ta_alert");
    if (saved) notice("status", saved);
    sessionStorage.removeItem("ta_alert");
  } catch {}
  function remember(text) {
    try {
      sessionStorage.setItem("ta_alert", text);
    } catch {}
  }

  let dirty = false;
  let leaving = false;
  document.addEventListener("input", (event) => {
    if (event.target.form) dirty = true;
  });
  document.addEventListener("submit", (event) => {
    if (event.defaultPrevented) return;
    const method =
      event.submitter?.getAttribute("formmethod") ??
      event.target.getAttribute("method");
    if (method !== "dialog") leaving = true;
  });
  addEventListener("beforeunload", () => {
    leaving = true;
  });

  function refresh(text) {
    if (leaving) return;
    if (
      !dirty &&
      !main.querySelector("details[open], dialog[open], .rename-inline")
    ) {
      location.reload();
      return;
    }
    if (document.getElementById("ta-stale")) return;
    const message = notice("status", (text || "This page has updates.") + " ");
    message.id = "ta-stale";
    const reload = document.createElement("button");
    reload.type = "button";
    reload.textContent = "Reload to see them";
    reload.addEventListener("click", () => location.reload());
    message.append(reload);
  }

  const stream = new EventSource(endpoint);
  stream.addEventListener("change", ({ data }) => {
    const event = JSON.parse(data);
    if (event.kind === "list.add" || event.kind === "list.remove") {
      if (location.pathname.startsWith("/l/"))
        remember(event.summary || "List updated");
    } else if (
      location.pathname === "/assign" &&
      ["task.status", "assignment.opened"].includes(event.kind)
    ) {
      remember(event.summary || "Activity updated");
    }
    refresh(event.summary);
  });
  stream.addEventListener("reset", () => refresh());
  stream.addEventListener("reauthenticate", () => {
    stream.close();
    refresh("Reload to reconnect.");
  });
  stream.addEventListener("revoked", () => {
    stream.close();
    if (!leaving) location.reload();
  });
}
