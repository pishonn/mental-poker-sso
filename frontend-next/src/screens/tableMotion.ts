import { inPhase } from "../ui/motion";

/** Keep staggered, one-shot animations on the same timeline during polling. */
export function tableMotion() {
  const starts = new Map<string, number>();
  return (tree: HTMLElement, scope: string, turn: string) => {
    const now = performance.now();
    const play = (node: HTMLElement, key: string, effect: string, duration: number, stagger = 0) => {
      const id = `${scope}:${key}`;
      const start = starts.get(id) ?? now + stagger;
      starts.set(id, start);
      if (starts.size > 512) starts.delete(starts.keys().next().value!);
      if (now >= start + duration) return;
      node.classList.add(effect);
      node.style.animationDuration = `${duration}ms`;
      node.style.animationDelay = `${start - now}ms`;
    };
    const one = (query: string, key: string, effect: string, duration: number, stagger?: number) => {
      const node = tree.querySelector<HTMLElement>(query);
      if (node) play(node, key, effect, duration, stagger);
    };
    const keyOf = (node: HTMLElement) => node.dataset.motion ?? "";
    const cards = tree.querySelectorAll<HTMLElement>(".felt .pcard.face, .felt .pcard.back");
    const groups: Record<string, number> = { deal: 0, board: 0, hole: 0 };
    cards.forEach((card) => {
      const kind = card.classList.contains("back") ? "deal" : card.closest(".board") ? "board" : "hole";
      const key = `card:${kind}:${card.dataset.pos}:${card.ariaLabel ?? ""}`;
      const effect = kind === "deal" ? "m-table-deal" : kind === "board" ? "m-table-board" : "m-table-flip";
      play(card, key, effect, kind === "deal" ? 620 : 570, groups[kind]++ * (kind === "deal" ? 64 : 78));
    });
    tree.querySelectorAll<HTMLElement>(".seat .action-pill").forEach((pill) => play(pill, `action:${keyOf(pill)}`, "m-table-chip", 470));
    tree.querySelectorAll<HTMLElement>(".seat.turn .plate").forEach((plate) => inPhase(plate, 2000));
    tree.querySelectorAll<HTMLElement>(".deck-card").forEach((card) => inPhase(card, 1800));
    tree.querySelectorAll<HTMLElement>("[data-recap]").forEach((card, i) => {
      play(card, `recap:${card.dataset.recap}:${card.ariaLabel ?? ""}`, "m-table-board", 500, i * 42);
    });
    const cue = tree.querySelector<HTMLElement>(".round-cue[data-motion]");
    if (cue) play(cue, `cue:${keyOf(cue)}`, "m-table-cue", 380);
    const prep = tree.querySelector<HTMLElement>(".prep-panel h2");
    if (prep) play(prep, `prep:${prep.textContent}`, "m-fade", 400);
    const street = tree.querySelector<HTMLElement>(".streets li.now");
    if (street) play(street, `street:${street.textContent}`, "m-pop", 420);
    const pot = tree.querySelector<HTMLElement>(".pot strong");
    if (pot) play(pot, `pot:${pot.textContent}`, "m-bump", 420);
    one(".dock.my-turn", `controls:${turn}`, "m-rise", 400);
    const hero = tree.querySelector<HTMLElement>(".result-hero[data-motion]");
    if (hero) play(hero, `result:${keyOf(hero)}`, "m-table-result", 680);
    if (hero?.dataset.tone === "win") one(".result-badge", "victory", "m-table-victory", 820, 120);
  };
}
