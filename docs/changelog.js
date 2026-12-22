(() => {
  const buttons = Array.from(document.querySelectorAll("[data-filter]"));
  const search = document.getElementById("clSearch");
  const entries = Array.from(document.querySelectorAll(".cl-entry"));
  const countEl = document.getElementById("clCount");
  const emptyEl = document.getElementById("clEmpty");
  const total = entries.length;
  let activeFilter = "all";

  function apply() {
    const q = (search?.value || "").trim().toLowerCase();
    let visible = 0;

    for (const el of entries) {
      const types = (el.dataset.type || "").split(/\s+/);
      const matchesFilter = activeFilter === "all" || types.includes(activeFilter);
      const matchesQuery = !q || el.textContent.toLowerCase().includes(q);
      const show = matchesFilter && matchesQuery;
      el.classList.toggle("hidden", !show);
      if (show) visible += 1;
    }

    if (countEl) {
      countEl.textContent = `${total} में से ${visible} वर्जन दिख रहे हैं`;
    }
    if (emptyEl) {
      emptyEl.classList.toggle("show", visible === 0);
    }
  }

  for (const btn of buttons) {
    btn.addEventListener("click", () => {
      activeFilter = btn.dataset.filter || "all";
      for (const b of buttons) b.classList.toggle("active", b === btn);
      apply();
    });
  }

  if (search) {
    search.addEventListener("input", apply);
  }

  apply();
})();
