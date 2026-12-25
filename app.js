// Without this file the page shows every way of working and the steps for all three systems.
function setUpTabs(list) {
  const tabs = [...list.querySelectorAll("[role=tab]")];
  const panels = tabs.map(tab => document.getElementById(tab.getAttribute("aria-controls")));

  function show(index) {
    tabs.forEach((tab, i) => {
      tab.setAttribute("aria-selected", i === index);
      tab.tabIndex = i === index ? 0 : -1;
      panels[i].hidden = i !== index;
      panels[i].classList.remove("play");
    });
  }

  // Shows a panel because the reader asked for it, so its turns appear one after another.
  function choose(index) {
    show(index);
    void panels[index].offsetWidth; // starts the animation again when the same tab is chosen twice
    panels[index].classList.add("play");
  }

  panels.forEach((panel, i) => {
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", tabs[i].id);
  });
  list.parentElement.classList.add("tabbed");
  list.hidden = false;

  tabs.forEach((tab, i) => {
    tab.addEventListener("click", () => choose(i));
    tab.addEventListener("keydown", event => {
      const after = (i + 1) % tabs.length, before = (i + tabs.length - 1) % tabs.length;
      const next = { ArrowRight: after, ArrowDown: after, ArrowLeft: before, ArrowUp: before, Home: 0, End: tabs.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      choose(next);
      tabs[next].focus();
    });
  });
  show(0);
  return { tabs, show };
}

setUpTabs(document.querySelector(".demo > .tabs"));
const systems = setUpTabs(document.querySelector(".systems > .tabs"));

// Phones and tablets also name Linux or Mac, but Nayaka does not run on them.
const agent = navigator.userAgent;
const mobile = /Android|iPhone|iPad/.test(agent) || (/Mac/.test(agent) && navigator.maxTouchPoints > 1);
const system = mobile ? -1 : /Windows/.test(agent) ? 2 : /Mac/.test(agent) ? 1 : /Linux/.test(agent) ? 0 : -1;
if (system >= 0) {
  systems.show(system);
  document.getElementById("main-action").textContent = `Install on ${systems.tabs[system].textContent}`;
}

const status = document.getElementById("status");
for (const button of document.querySelectorAll(".copy")) {
  button.hidden = false;
  button.addEventListener("click", async () => {
    const code = button.previousElementSibling;
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = "Copied";
      status.textContent = "Command copied";
    } catch {
      // The browser refused, so select the command for a copy by hand.
      getSelection().selectAllChildren(code);
      button.textContent = "Selected";
      status.textContent = "Command selected. Copy it with your keyboard.";
    }
    setTimeout(() => { button.textContent = "Copy"; status.textContent = ""; }, 2000);
  });
}
