(() => {
  const key = "ta-theme";
  let choice = "auto";
  try {
    const saved = localStorage.getItem(key);
    if (saved === "dark" || saved === "light") choice = saved;
  } catch {}
  if (choice !== "auto") document.documentElement.dataset.theme = choice;
  document.addEventListener("DOMContentLoaded", () => {
    const button = document.createElement("button");
    const announcement = document.createElement("span");
    button.type = "button";
    button.className = "theme-toggle";
    announcement.className = "sr-only";
    announcement.setAttribute("role", "status");
    announcement.setAttribute("aria-live", "polite");
    const update = () => {
      const mode =
        choice === "auto" ? "System" : choice === "dark" ? "Dark" : "Light";
      button.textContent = `Theme: ${mode}`;
      button.setAttribute(
        "aria-label",
        `Theme: ${mode}. Activate to switch theme`,
      );
      announcement.textContent = `Theme set to ${mode}`;
    };
    button.addEventListener("click", () => {
      choice =
        choice === "auto" ? "dark" : choice === "dark" ? "light" : "auto";
      if (choice === "auto") delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = choice;
      try {
        if (choice === "auto") localStorage.removeItem(key);
        else localStorage.setItem(key, choice);
      } catch {}
      update();
    });
    update();
    const host = document.querySelector(".sidebar") ?? document.querySelector(".assignee-top") ?? document.querySelector("main") ?? document.body;
    host.append(announcement, button);
  });
})();
