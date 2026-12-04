for (const time of document.querySelectorAll("time[datetime]")) {
  const instant = new Date(time.dateTime);
  time.textContent = instant.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    ...(time.hasAttribute("data-absolute") ? { timeZoneName: "short" } : {}),
  });
}

for (const field of document.querySelectorAll("input[name=timezoneOffset]")) {
  const form = field.form;
  const date = form?.elements.deadlineDate;
  const time = form?.elements.deadlineTime;
  if (!date || !time) continue;
  const original = date.dataset.deadline;
  if (original) {
    const instant = new Date(original);
    const local = new Date(
      instant.getTime() - instant.getTimezoneOffset() * 60_000,
    ).toISOString();
    date.value = local.slice(0, 10);
    time.value = local.slice(11, 16);
  }
  form.addEventListener("submit", () => {
    field.value = date.value
      ? new Date(date.value + "T" + (time.value || "23:59")).getTimezoneOffset()
      : "";
  });
}

document.addEventListener("click", async (event) => {
  if (!(event.target instanceof Element)) return;
  const copy = event.target.closest("[data-copy]");
  if (copy) {
    const input = document.getElementById(copy.dataset.copy);
    const output = document.getElementById(copy.dataset.copy + "-status");
    if (!input || !output) return;
    try {
      await navigator.clipboard.writeText(input.value);
      output.textContent = "Link copied.";
    } catch {
      input.select();
      output.textContent =
        "The link is selected. Press Ctrl+C or Cmd+C to copy it.";
    }
  }
  const opener = event.target.closest("[data-dialog]");
  const dialog = opener && document.getElementById(opener.dataset.dialog);
  if (dialog instanceof HTMLDialogElement && dialog.showModal) {
    event.preventDefault();
    dialog.addEventListener("close", () => opener.focus(), { once: true });
    dialog.showModal();
  }
  if (event.target.closest("[data-close-dialog]"))
    event.target.closest("dialog")?.close();
  const blocker = event.target.closest("[data-block]");
  const box = blocker?.closest("form")?.querySelector("[data-block-note]");
  if (box) {
    event.preventDefault();
    box.hidden = false;
    box.querySelector("textarea")?.focus();
  }
});

for (const dialog of document.querySelectorAll("dialog")) {
  function outside(event) {
    if (event.target !== dialog) return false;
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    return (
      event.clientX < left ||
      event.clientX > right ||
      event.clientY < top ||
      event.clientY > bottom
    );
  }
  let beganOutside = false;
  dialog.addEventListener("pointerdown", (event) => {
    beganOutside = outside(event);
  });
  dialog.addEventListener("click", (event) => {
    if (beganOutside && outside(event)) dialog.close();
  });
  if (dialog.hasAttribute("data-reopen") && dialog.showModal)
    dialog.showModal();
}

const view = document.querySelector("[data-assignment-view]")?.dataset
  .assignmentView;
if (view && navigator.sendBeacon)
  navigator.sendBeacon(view, new Blob([], { type: "text/plain" }));

const statusNotice = document.querySelector("[data-status-notice]");
if (statusNotice) {
  addEventListener("pageshow", () => {
    // Native fragment navigation can move focus after deferred scripts run.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const active = document.activeElement;
      const fragment = document.getElementById(location.hash.slice(1));
      if (active === document.body || active === fragment) statusNotice.focus();
    }));
  }, { once: true });
}
