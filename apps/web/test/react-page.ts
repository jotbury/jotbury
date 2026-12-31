// As much of a browser as React needs to show a hook or a small component, for tests that run without one.

export class FakeNode extends EventTarget {
  nodeType = 1;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  style = {};
  attributes = new Map<string, string>();
  tagName: string;
  constructor(tagName: string) {
    super();
    this.tagName = tagName;
  }
  get nodeName() {
    return this.tagName;
  }
  get ownerDocument() {
    return page;
  }
  set textContent(_: string) {
    this.childNodes = []; // React empties the place it draws in
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  appendChild(child: FakeNode) {
    this.childNodes.push(child);
    child.parentNode = this;
  }
  insertBefore(child: FakeNode, next: FakeNode) {
    this.childNodes = this.childNodes.filter((c) => c !== child);
    this.childNodes.splice(this.childNodes.indexOf(next), 0, child);
    child.parentNode = this;
  }
  removeChild(child: FakeNode) {
    this.childNodes = this.childNodes.filter((c) => c !== child);
    child.parentNode = null;
  }
  focus() {
    page.activeElement = this;
  }
}

/** React notices what is typed by watching this property, so it has to be one of the class, as in a browser. */
export class FakeInput extends FakeNode {
  type = 'text';
  private text = '';
  get value() {
    return this.text;
  }
  set value(text: string) {
    this.text = text;
  }
}

/** A choice of a FakeSelect. As in a browser, choosing one takes the place of the other. */
export class FakeOption extends FakeNode {
  get value() {
    return this.attributes.get('value') ?? '';
  }
  set selected(yes: boolean) {
    if (yes) (this.parentNode as FakeSelect).chosen = this;
  }
}

export class FakeSelect extends FakeNode {
  chosen: FakeOption | undefined;
  get options() {
    return this.childNodes as FakeOption[];
  }
  get value() {
    return this.chosen?.value ?? '';
  }
  set value(value: string) {
    this.chosen = this.options.find((option) => option.value === value);
  }
}

/** The document. `visibilityState`: 'hidden' once another tab is shown. */
export const page = Object.assign(new EventTarget(), {
  nodeType: 9,
  visibilityState: 'visible',
  activeElement: null as FakeNode | null,
  oninput: null, // that it exists tells React that this browser reports typing
  createElement: (name: string) => {
    const Kind = { input: FakeInput, select: FakeSelect, option: FakeOption }[name] ?? FakeNode;
    return new Kind(name.toUpperCase());
  },
});
export const browserWindow = Object.assign(new EventTarget(), { document: page, HTMLIFrameElement: class {} });
Object.assign(globalThis, { window: browserWindow, document: page, IS_REACT_ACT_ENVIRONMENT: true });

// Only now: React looks for the browser when it is loaded.
const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
type Shown = Parameters<ReturnType<typeof createRoot>['render']>[0];

/** Draws something. `input` is the text field in it, `does` an event at that field, or at what is given, as the browser reports it. */
export async function show(first: Shown) {
  const place = new FakeNode('DIV');
  const root = createRoot(place as unknown as Element);
  const draw = (what: Shown) => act(async () => root.render(what));
  await draw(first);
  const input = () => place.childNodes[0] as FakeInput;
  const does = (type: string, more: object = {}, at: FakeNode = input()) =>
    act(async () => {
      const event = Object.assign(new Event(type, { cancelable: true }), more);
      Object.defineProperty(event, 'target', { value: at });
      place.dispatchEvent(event);
    });
  return {
    draw,
    input,
    does,
    type: (text: string) => {
      Object.getOwnPropertyDescriptor(FakeInput.prototype, 'value')!.set!.call(input(), text);
      return does('input');
    },
    away: () => act(async () => root.unmount()),
  };
}

/** The tab is shown or hidden. */
export function turnTab(visibilityState: 'visible' | 'hidden'): Promise<void> {
  page.visibilityState = visibilityState;
  return act(async () => void page.dispatchEvent(new Event('visibilitychange')));
}

/** The tab is closed or refreshed. */
export function closeTab(): Promise<void> {
  return act(async () => void browserWindow.dispatchEvent(new Event('pagehide')));
}
