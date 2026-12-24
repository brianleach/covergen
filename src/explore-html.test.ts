import { describe, expect, it } from "vitest";
import { listElements, mergeAriaNames, unquoteAria, parseAriaSnapshot, parseSnapshot } from "./explore-html.js";

const names = (html: string) => parseSnapshot(`<html><body>${html}</body></html>`, "https://app.test/").elements.map((e) => `${e.role}:${e.name}`);

describe("accessible names in the parser", () => {
  it("reads aria-labelledby, joining several ids with a space", () => {
    expect(names(`<h2 id="t">Billing</h2><span id="s">card</span><button aria-labelledby="t s">x</button>`)).toEqual(["button:Billing card"]);
  });

  it("reads aria-label", () => {
    expect(names(`<input aria-label="Display name">`)).toEqual(["textbox:Display name"]);
  });

  it("reads a label by for= and a wrapping label, without the wrapped control's own text", () => {
    expect(names(`<label for="e">Email</label><input id="e" placeholder="you@example.test">`)).toEqual(["textbox:Email"]);
    expect(names(`<label><input type="checkbox"> Remember me</label>`)).toEqual(["checkbox:Remember me"]);
    expect(names(`<label>Size <select><option>Small</option></select></label>`)).toEqual(["combobox:Size"]);
  });

  it("reads own text, an image's alt inside a link or button, then title, placeholder and value", () => {
    expect(names(`<a href="/x">Items</a><button><img src="g.png" alt="Settings"></button>`)).toEqual(["link:Items", "button:Settings"]);
    expect(names(`<input title="Search" placeholder="Type">`)).toEqual(["textbox:Search"]);
    expect(names(`<input placeholder="Type" value="v">`)).toEqual(["textbox:Type"]);
    expect(names(`<input type="submit" value="Send">`)).toEqual(["button:Send"]);
  });

  it("ranks aria-labelledby over aria-label over a label over text", () => {
    expect(names(`<span id="a">From id</span><label for="b">From label</label><button id="b" aria-labelledby="a" aria-label="From aria">Text</button>`)).toEqual(["button:From id"]);
    expect(names(`<label for="b">From label</label><button id="b" aria-label="From aria">Text</button>`)).toEqual(["button:From aria"]);
    expect(names(`<label for="b">From label</label><button id="b">Text</button>`)).toEqual(["button:From label"]);
  });

  it("falls through cleanly when aria-labelledby names a missing id", () => {
    expect(names(`<button aria-labelledby="nope" aria-label="Fallback">x</button>`)).toEqual(["button:Fallback"]);
    expect(names(`<input aria-labelledby="nope">`)).toEqual(["textbox:"]);
  });
});

const SNAPSHOT = `- navigation:
  - link "Items":
    - /url: /items
  - link "Log out"
- heading "Profile" [level=1]
- text: Hello
- textbox "Display name"
- button "Save \\"draft\\"" [disabled]
- button "Made by script"`;

describe("parseAriaSnapshot", () => {
  it("keeps the interactive nodes in order and decodes quoted names", () => {
    expect(parseAriaSnapshot(SNAPSHOT)).toEqual([
      { role: "link", name: "Items" },
      { role: "link", name: "Log out" },
      { role: "textbox", name: "Display name" },
      { role: "button", name: 'Save "draft"' },
      { role: "button", name: "Made by script" },
    ]);
  });
});

describe("mergeAriaNames", () => {
  it("lets the snapshot's name win per role and order, keeps mutating, and appends what only the snapshot has", () => {
    const parsed = [
      { role: "link", name: "Items", mutating: false },
      { role: "link", name: "Log out", mutating: true },
      { role: "textbox", name: "", mutating: true },
      { role: "button", name: "Save", mutating: true },
    ];
    const merged = mergeAriaNames(parsed, parseAriaSnapshot(SNAPSHOT));
    expect(merged.elements).toEqual([
      { role: "link", name: "Items", mutating: false },
      { role: "link", name: "Log out", mutating: true },
      { role: "textbox", name: "Display name", mutating: true },
      { role: "button", name: 'Save "draft"', mutating: true },
      { role: "button", name: "Made by script", mutating: true },
    ]);
    expect(merged).toMatchObject({ corrected: 2, appended: 1 });
  });

  it("appends a link as read-only unless its name is destructive", () => {
    const merged = mergeAriaNames([], [{ role: "link", name: "Reports" }, { role: "link", name: "Sign out" }]);
    expect(merged.elements.map((e) => e.mutating)).toEqual([false, true]);
  });
});

describe("unquoteAria", () => {
  it("reads the lines Playwright quotes, nested and escaped, and leaves the others", () => {
    // Printed by Playwright 1.65 for controls with these names.
    const text = [
      `- 'button "Off: x" [disabled]': z`,
      `- 'button "Kids: y"':`,
      `  - 'link "Tag #1"':`,
      `    - /url: "/a: b"`,
      `  - 'button "Don\'\'t: stop"'`,
      `- 'button "Say \\"hi\\": now"'`,
      `- 'button "back\\\\slash: {x}"'`,
      `- button "'quoted'"`,
      `- text: it's 'fine'`,
    ].join("\n");
    expect(parseAriaSnapshot(text).map((e) => e.name)).toEqual(["'quoted'"]);
    expect(parseAriaSnapshot(unquoteAria(text)).map((e) => `${e.role} ${e.name}`)).toEqual([
      "button Off: x", "button Kids: y", "link Tag #1", "button Don't: stop", 'button Say "hi": now', "button back\\slash: {x}", "button 'quoted'",
    ]);
  });
});

describe("listElements", () => {
  const el = (name: string, mutating = false, role = "button") => ({ role, name, mutating });
  const list = (parsed: ReturnType<typeof el>[], ...tree: [role: string, name: string][]) =>
    listElements({ elements: parsed, traits: [] }, tree.map(([role, name]) => ({ role, name }))).map((e) => [e.role, e.name, e.mutating, e.visible]);

  it("does not give a hidden control's flag, or its place, to the next one", () => {
    // mergeAriaNames pairs these by order, which leaves a harmless "Save" and a Close that writes.
    expect(list([el("Panel"), el("Save", true), el("Close")], ["button", "Save"], ["button", "Close"])).toEqual([
      ["button", "Panel", false, false],
      ["button", "Save", true, true],
      ["button", "Close", false, true],
    ]);
  });

  it("takes the tree's name when the counts agree, and remembers the parser's", () => {
    expect(listElements({ elements: [el("x"), el("Close")], traits: [] }, [{ role: "button", name: "Close" }, { role: "button", name: "Remove" }])).toEqual([
      { role: "button", name: "Remove", parsedName: "x", mutating: true, visible: true },
      { role: "button", name: "Close", mutating: false, visible: true },
    ]);
  });

  it("counts a name as a write when it could belong to an element that writes, or to none", () => {
    expect(list([el(""), el("Go", true)], ["button", "Open"])).toEqual([["button", "Open", true, true], ["button", "Go", true, false]]);
    expect(list([el("")], ["button", "Open"], ["button", "Pin"])).toEqual([["button", "Open", true, true], ["button", "Pin", true, true]]);
    expect(list([el("", false, "link")], ["link", "Open"], ["link", "Pin"])).toEqual([["link", "Open", false, true], ["link", "Pin", false, true]]);
  });

  it("counts a control owned by a form elsewhere, and a file input, as a write", () => {
    const page = parseSnapshot(`<button form="late">Go</button><button form="">Stay</button><label>Up <input type="file"></label><form id="late"></form>`, "http://x.test/");
    const tree = [{ role: "button", name: "Go" }, { role: "button", name: "Stay" }, { role: "button", name: "Up" }];
    expect(listElements(page, tree)).toEqual(tree.map((c, i) => ({ ...c, mutating: i !== 1, visible: true })));
  });

  it("adds what only the tree has when it is interactive, and knows a search box by its narrower role", () => {
    expect(list([el("Find", false, "textbox"), el("Gone", false, "textbox")], ["searchbox", "Find"], ["listbox", "Rows"], ["link", "Log out"])).toEqual([
      ["textbox", "Find", false, true],
      ["textbox", "Gone", false, false],
      ["searchbox", "Find", true, true],
      ["link", "Log out", true, true],
    ]);
  });
});

describe("script and style bodies", () => {
  it("are not markup, so a tag inside a string literal is not an element", () => {
    expect(names(`<a href="/a">A</a><script>el.innerHTML = "<button>Ghost</button>";</script><style>a::after { content: "<b>" }</style>`)).toEqual(["link:A"]);
  });
});
