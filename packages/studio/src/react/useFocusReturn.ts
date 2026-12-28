import { useEffect } from "react";

const FALLBACK = ":is(.tsqs-main, .tsqs-tree) button:not(:disabled)";

const labelOf = (element: Element) =>
  element instanceof HTMLButtonElement
    ? element.getAttribute("aria-label") ?? element.textContent
    : null;

/**
 * Gives the focus back when the element that has it disappears, for example
 * when a dialog or the side panel closes or when a row was deleted. It returns
 * to what the user used before: that element, or the button that has taken its
 * place, such as "Edit row 3" after the third row is gone.
 */
export function useFocusReturn(root: HTMLElement | null) {
  useEffect(() => {
    if (!root) return;
    const used: { element: HTMLElement; label: string | null }[] = [];
    // False once the user has left on their own.
    let inside = false;
    const active = () =>
      (root.getRootNode() as Document | ShadowRoot).activeElement;
    const isLost = () => {
      const element = active();
      return !element || element === root.ownerDocument.body;
    };

    const remember = (element: HTMLElement) => {
      inside = true;
      const at = used.findIndex((item) => item.element === element);
      if (at >= 0) used.splice(at, 1);
      used.push({ element, label: labelOf(element) });
      if (used.length > 30) used.shift();
    };
    const onFocus = (event: FocusEvent) =>
      remember(event.target as HTMLElement);
    // Safari does not focus a button that is clicked.
    const onClick = (event: MouseEvent) => {
      const button = (event.target as Element).closest?.("button");
      if (button) remember(button);
    };
    const onBlur = ({ target }: FocusEvent) =>
      queueMicrotask(() => {
        const element = target as HTMLElement;
        const taken = !element.isConnected || element.matches(":disabled");
        if (!taken && !root.contains(active())) inside = false;
      });

    const giveBack = () => {
      const last = used[used.length - 1];
      if (!inside || !last || last.element.isConnected) return;
      if (!root.isConnected || !isLost()) return;
      const focus = (element: HTMLElement | null | undefined) => {
        element?.focus({ preventScroll: true });
        return !!element && active() === element;
      };
      const buttons = [...root.querySelectorAll("button")];
      for (const { element, label } of [...used].reverse()) {
        const next = element.isConnected
          ? element
          : label && buttons.find((button) => labelOf(button) === label);
        if (next && focus(next)) return;
      }
      focus(root.querySelector<HTMLElement>(FALLBACK));
    };
    const observer = new MutationObserver(giveBack);

    root.addEventListener("focusin", onFocus);
    root.addEventListener("focusout", onBlur);
    root.addEventListener("click", onClick);
    observer.observe(root, { childList: true, subtree: true });
    return () => {
      root.removeEventListener("focusin", onFocus);
      root.removeEventListener("focusout", onBlur);
      root.removeEventListener("click", onClick);
      observer.disconnect();
    };
  }, [root]);
}
