(() => {
  const key = "ta_open_lists";
  const read = () => {
    try {
      return new Set(JSON.parse(sessionStorage.getItem(key) || "[]"));
    } catch {
      return new Set();
    }
  };
  const open = read();
  for (const d of document.querySelectorAll("details.list-row")) {
    if (open.has(d.id)) d.open = true;
    d.addEventListener("toggle", () => {
      try {
        const s = read();
        d.open ? s.add(d.id) : s.delete(d.id);
        sessionStorage.setItem(key, JSON.stringify([...s]));
      } catch {}
    });
  }
  const bar = document.getElementById("select-tasks");
  const selectionKey = bar ? "ta_selection:" + bar.dataset.selectionOwner : null;
  const selection = new Set();
  const boxes = [...document.querySelectorAll('input[type="checkbox"][name=taskIds]')];
  const visibleIds = new Set(boxes.map((box) => box.value));
  function persistSelection() {
    try {
      if (selectionKey) sessionStorage.setItem(selectionKey, JSON.stringify([...selection]));
    } catch {}
  }
  try {
    const saved = JSON.parse(selectionKey ? sessionStorage.getItem(selectionKey) || "[]" : "[]");
    for (const id of saved) if (/^[0-9a-f]{24}$/.test(id)) selection.add(id);
  } catch {}
  for (const box of boxes) box.checked = selection.has(box.value) || box.checked;

  let drag = null;
  const ticked = (id) => {
    return selection.has(id) ? [...selection] : [id];
  };
  document.addEventListener("dragstart", (e) => {
    const t =
      e.target instanceof Element &&
      e.target.closest("[data-drag-template],[data-drag-copy]");
    if (!t) return;
    drag = t.dataset.dragTemplate
      ? { ids: ticked(t.dataset.dragTemplate) }
      : { copy: t.dataset.dragCopy, url: t.dataset.removeUrl };
    e.dataTransfer.effectAllowed = "copy";
    e.dataTransfer.setData("text/plain", t.textContent.trim());
    document.body.classList.add(
      drag.ids ? "dragging-template" : "dragging-copy",
    );
  });
  const clear = () => {
    drag = null;
    document.body.classList.remove("dragging-template", "dragging-copy");
    for (const x of document.querySelectorAll(".drop-over"))
      x.classList.remove("drop-over");
  };
  document.addEventListener("dragend", clear);
  const target = (e) => {
    if (!drag || !(e.target instanceof Element)) return null;
    return drag.ids
      ? e.target.closest("[data-drop-list]")
      : e.target.closest("[data-drop-templates]");
  };
  document.addEventListener("dragover", (e) => {
    const z = target(e);
    for (const x of document.querySelectorAll(".drop-over"))
      if (x !== z) x.classList.remove("drop-over");
    if (!z) return;
    e.preventDefault();
    z.classList.add("drop-over");
  });
  document.addEventListener("drop", async (e) => {
    const z = target(e);
    if (!z) return;
    e.preventDefault();
    const d = drag;
    clear();
    const token = document.querySelector("input[name=csrf]");
    const body = new URLSearchParams();
    let url;
    if (d.ids) {
      url = z.dataset.addUrl;
      for (const id of d.ids) body.append("taskIds", id);
      try {
        const s = read();
        s.add(z.id);
        sessionStorage.setItem(key, JSON.stringify([...s]));
      } catch {}
    } else {
      url = d.url;
      body.set("taskId", d.copy);
    }
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: {
          "x-csrf-token": token ? token.value : "",
          "content-type": "application/x-www-form-urlencoded",
        },
        body,
      });
      if (!r.ok) throw new Error("failed");
    } catch {
      try {
        sessionStorage.setItem(
          "ta_alert",
          "Could not move that Task. Try again.",
        );
      } catch {}
    }
    location.reload();
  });
  if (bar) {
    const add = bar.querySelector("[data-add-existing]");
    const create = bar.querySelector("[data-create-share]");
    const clear = bar.querySelector("[data-clear-selection]");
    const sync = () => {
      for (const box of boxes) {
        if (box.checked) selection.add(box.value);
        else selection.delete(box.value);
      }
      persistSelection();
      const count = selection.size;
      bar.querySelector("[data-sel-count]").textContent = count;
      create.setAttribute("aria-disabled", String(!count));
      clear.setAttribute("aria-disabled", String(!count));
      add?.setAttribute("aria-disabled", String(!count || !bar.elements.listId.value));
    };
    bar.addEventListener("submit", (event) => {
      if (!selection.size || !bar.elements.listId?.value) {
        event.preventDefault();
        return;
      }
      for (const id of selection) {
        if (visibleIds.has(id)) continue;
        const input = document.createElement("input");
        input.type = "hidden";
        input.name = "taskIds";
        input.value = id;
        bar.append(input);
      }
      selection.clear();
      persistSelection();
    });
    document.addEventListener("change", (e) => {
      if (e.target.matches("input[name=taskIds], #add-target")) sync();
    });
    bar
      .querySelector("[data-clear-selection]")
      .addEventListener("click", () => {
        if (clear.getAttribute("aria-disabled") === "true") return;
        for (const box of boxes) box.checked = false;
        selection.clear();
        sync();
      });
    bar
      .querySelector("[data-create-share]")
      .addEventListener("click", async (e) => {
        const b = e.currentTarget,
          out = bar.querySelector("[data-share-status]"),
          token = document.querySelector("input[name=csrf]"),
          body = new URLSearchParams();
        if (b.getAttribute("aria-disabled") === "true") return;
        for (const id of selection) body.append("taskIds", id);
        body.set("name", bar.elements.name.value);
        body.set("link", "1");
        b.disabled = true;
        try {
          const r = await fetch("/assign/lists", {
            method: "POST",
            headers: {
              "x-csrf-token": token ? token.value : "",
              "content-type": "application/x-www-form-urlencoded",
            },
            body,
          });
          if (!r.ok) {
            const details = await r.json().catch(() => null);
            throw new Error(details?.error || "Could not create the list. Try again.");
          }
          const { url, listId, name } = await r.json();
          let note =
            "List \u201c" + name + "\u201d created. Use Copy link to copy it.";
          try {
            await navigator.clipboard.writeText(url);
            note = "List \u201c" + name + "\u201d created and link copied.";
          } catch {}
          try {
            sessionStorage.setItem("ta_alert", note);
          } catch {}
          selection.clear();
          persistSelection();
          location.href = "/assign/tasks?list=" + listId + "#list-" + listId;
        } catch (error) {
          b.disabled = false;
          if (out) out.textContent = error instanceof Error ? error.message : "Could not create the list. Try again.";
        }
      });
    sync();
  }
  const startRename = (d) => {
    const n = d.querySelector(".list-name");
    if (!n || d.querySelector("form.rename-inline")) return;
    const token = document.querySelector("input[name=csrf]"),
      old = n.textContent,
      f = document.createElement("form");
    f.className = "rename-inline";
    f.method = "post";
    f.action = "/assign/lists/" + d.id.slice(5) + "/edit";
    if (token) {
      const c = document.createElement("input");
      c.type = "hidden";
      c.name = "csrf";
      c.value = token.value;
      f.append(c);
    }
    const i = document.createElement("input");
    i.name = "name";
    i.value = old;
    i.maxLength = 80;
    i.setAttribute("aria-label", "List name");
    f.append(i);
    let done = false;
    const cancel = () => {
      if (done) return;
      done = true;
      f.replaceWith(n);
      n.hidden = false;
    };
    const save = () => {
      if (done) return;
      const v = i.value.trim();
      if (!v || v === old) {
        cancel();
        return;
      }
      done = true;
      f.requestSubmit();
    };
    i.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        cancel();
      } else if (e.key === "Enter") {
        e.preventDefault();
        save();
      }
    });
    i.addEventListener("blur", () => {
      if (i.value.trim() !== old) save();
    });
    for (const t of ["click", "keyup"])
      f.addEventListener(t, (e) => {
        e.stopPropagation();
        if (t === "click" || e.key === " ") e.preventDefault();
      });
    n.hidden = true;
    n.after(f);
    i.focus();
    i.select();
  };
  window.startListRename = (id) => {
    const d = document.getElementById("list-" + id);
    if (d) {
      d.open = true;
      startRename(d);
    }
  };
  document.addEventListener("click", (e) => {
    const t =
      e.target instanceof Element && e.target.closest("[data-rename-link]");
    if (!t) return;
    e.preventDefault();
    e.stopPropagation();
    startRename(t.closest("details"));
  });
  document.addEventListener("dblclick", (e) => {
    const t = e.target instanceof Element && e.target.closest(".list-name");
    if (t) startRename(t.closest("details"));
  });
  const asked = document.querySelector("details[data-rename]");
  if (asked) {
    startRename(asked);
    addEventListener(
      "load",
      () => {
        const i = asked.querySelector(".rename-inline input[name=name]");
        if (i && document.activeElement === document.body) {
          i.focus();
          i.select();
        }
      },
      { once: true },
    );
  }
  document.addEventListener("click", async (e) => {
    const b =
      e.target instanceof Element && e.target.closest("[data-create-link]");
    if (!b) return;
    const out = b.parentElement.querySelector("[role=status]"),
      token = document.querySelector("input[name=csrf]");
    b.disabled = true;
    try {
      const r = await fetch(b.dataset.createLink, {
        method: "POST",
        headers: { "x-csrf-token": token ? token.value : "" },
      });
      if (!r.ok) throw new Error("failed");
      const { url } = await r.json();
      let note = "Link created. Use Copy link to copy it.";
      try {
        await navigator.clipboard.writeText(url);
        note = "Link created and copied.";
      } catch {}
      try {
        sessionStorage.setItem("ta_alert", note);
      } catch {}
      location.reload();
    } catch {
      b.disabled = false;
      if (out) out.textContent = "Could not create the link. Try again.";
    }
  });
})();
