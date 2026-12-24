// Shared by the browser suites that check the dark theme. It registers no tests itself.
import assert, { record } from "./evidence.mjs";

export const DARK_PAGE = "rgb(12, 26, 40)";
export const DARK_TEXT = "rgb(237, 242, 246)";
export const LIGHT_PAGE = "rgb(255, 255, 255)";

/** Prints every value before failing, so that one run shows all differences. */
export function themeChecks() {
  const failed = [];
  return {
    check(name, expected, actual, pass = JSON.stringify(actual) === JSON.stringify(expected)) {
      record({ name, expected, actual, pass, isPublic: true });
      if (!pass) failed.push(name);
    },
    done() {
      assert.public.deepEqual(failed, [], "Theme checks that failed");
    },
  };
}

/** Init script. Records the theme at the moment the parser adds <body> and measures the colors a visitor sees. */
export function themeProbe() {
  const parse = color => {
    const [r, g, b, a = 1] = color.match(/[\d.]+/g).map(Number);
    return [r, g, b, a];
  };
  const over = ([r, g, b, a], under) => [r, g, b].map((channel, i) => channel * a + under[i] * (1 - a));
  // The background behind an element: its own and its ancestors' layers down to the first opaque one.
  const background = element => {
    const layers = [];
    for (let node = element; node; node = node.parentElement) {
      layers.push(parse(getComputedStyle(node).backgroundColor));
      if (layers.at(-1)[3] === 1) break;
    }
    return layers.reduceRight((under, layer) => over(layer, under), [255, 255, 255]);
  };
  const luminance = color => color.map(value => value / 255)
    .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
  window.themeProbe = {
    atBody: null,
    background: element => `rgb(${background(element).map(Math.round).join(", ")})`,
    luminance: element => luminance(background(element)),
    contrast(element) {
      const behind = background(element);
      const [light, dark] = [luminance(over(parse(getComputedStyle(element).color), behind)), luminance(behind)]
        .sort((a, b) => b - a);
      return (light + 0.05) / (dark + 0.05);
    },
  };
  new MutationObserver((_, observer) => {
    if (!document.body) return;
    window.themeProbe.atBody = document.documentElement.dataset.theme ?? null;
    observer.disconnect();
  }).observe(document, { childList: true, subtree: true });
}

export const themeState = page => page.evaluate(() => ({
  theme: document.documentElement.dataset.theme,
  atBody: window.themeProbe.atBody,
  page: window.themeProbe.background(document.body),
  icon: ["sun", "moon"].filter(name =>
    getComputedStyle(document.querySelector(`#theme-toggle .${name}`)).display !== "none").join(),
}));
