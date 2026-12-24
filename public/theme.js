// A classic script in <head>, not a module: it has to run before the first paint. The CSP allows no inline script.
// Light is the default and the setting of the system does not count. The choice stays in this browser.
(() => {
  const KEY = "scaletag-theme";
  const root = document.documentElement;
  // False once a choice could not be saved: the page then keeps its own theme.
  let stored = true;

  // null when storage cannot be read.
  function saved() {
    try {
      return window.localStorage.getItem(KEY) === "dark" ? "dark" : "light";
    } catch {
      return null;
    }
  }

  function apply(theme) {
    root.dataset.theme = theme;
    // Colors the page while the stylesheet is still loading.
    document.querySelector('meta[name="color-scheme"]')?.setAttribute("content", theme);
    document.dispatchEvent(new Event("scaletag-theme"));
  }

  window.scaletagTheme = {
    get: () => root.dataset.theme,
    toggle() {
      const theme = root.dataset.theme === "dark" ? "light" : "dark";
      apply(theme);
      try {
        window.localStorage.setItem(KEY, theme);
        stored = true;
      } catch {
        stored = false;
      }
    },
  };

  apply(saved() ?? "light");

  // Going back can show a page from before the theme was changed.
  window.addEventListener("pageshow", event => {
    const theme = event.persisted && stored ? saved() : null;
    if (theme && theme !== root.dataset.theme) apply(theme);
  });
})();
