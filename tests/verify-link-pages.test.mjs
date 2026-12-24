import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

// /verify-whatsapp and /verify-telegram are opened from the bot's message and
// hand the code to the app. Without the app nothing happens, so each page must
// stop waiting and say what to do. This runs the real page components with a
// small stand-in for React's hooks, a clock and the address bar.

async function openPage(name, search) {
  const source = await readFile(
    new URL(`../src/routes/${name}.tsx`, import.meta.url),
    "utf8",
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });

  const timers = [];
  const window = {
    location: { href: `https://moneko.io/${name}` },
    setTimeout: (callback, delay) => timers.push({ callback, delay }),
    clearTimeout: () => {},
  };
  const context = createContext({ window });

  // One render at a time: state by call order, effects run after the render
  // when their dependencies changed.
  const states = [];
  const effects = [];
  let cursor = 0;
  let pending = [];
  const sameDeps = (a, b) =>
    a && b && a.length === b.length && a.every((value, i) => value === b[i]);
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in states)) states[index] = initial;
      return [states[index], (value) => (states[index] = value)];
    },
    useMemo: (compute) => compute(),
    useEffect(effect, deps) {
      const index = cursor++;
      if (!sameDeps(effects[index], deps)) pending.push(effect);
      effects[index] = deps;
    },
  };
  const modules = {
    react,
    "react/jsx-runtime": jsxRuntime,
    "@tanstack/react-router": {
      createFileRoute: () => (options) => ({
        ...options,
        useSearch: () => search,
      }),
    },
    "@/i18n/react": { useT: (namespace) => (key) => `${namespace}.${key}` },
  };
  const page = new SourceTextModule(outputText, { context });
  await page.link((specifier) => {
    const exports = modules[specifier];
    assert.ok(exports, `unexpected import ${specifier}`);
    return new SyntheticModule(Object.keys(exports), function () {
      for (const [key, value] of Object.entries(exports)) {
        this.setExport(key, value);
      }
    }, { context });
  });
  await page.evaluate();
  const Page = page.namespace.Route.component;

  const render = () => {
    cursor = 0;
    pending = [];
    const html = renderToStaticMarkup(Page());
    for (const effect of pending) effect();
    return html;
  };
  render();
  return {
    window,
    timers,
    /** What the page shows now. */
    show: render,
    /** Lets the waiting time pass. */
    wait() {
      for (const timer of timers.splice(0)) timer.callback();
    },
  };
}

for (const name of ["verify-whatsapp", "verify-telegram"]) {
  test(`/${name} hands the code to the app`, async () => {
    const page = await openPage(name, { otp: "123456" });
    assert.equal(page.window.location.href, `moneko://${name}?otp=123456`);
    assert.match(page.show(), new RegExp(`${name}\\.opening_mobile_app`));
  });

  test(`/${name} stops waiting when the app does not open`, async () => {
    const page = await openPage(name, { otp: "123456" });
    page.wait();
    const html = page.show();
    assert.doesNotMatch(html, /animate-spin/);
    assert.doesNotMatch(html, new RegExp(`${name}\\.opening_mobile_app`));
    assert.match(html, new RegExp(`${name}\\.app_did_not_open`));
    assert.match(html, new RegExp(`href="moneko://${name}\\?otp=123456"`));
    assert.match(html, new RegExp(`${name}\\.open_the_app`));
  });

  test(`/${name} without a code says so instead of waiting`, async () => {
    const page = await openPage(name, { otp: undefined });
    const html = page.show();
    assert.equal(page.window.location.href, `https://moneko.io/${name}`);
    assert.doesNotMatch(html, /animate-spin/);
    assert.match(
      html,
      new RegExp(`${name}\\.missing_verification_code_please_open_the`),
    );
  });
}
