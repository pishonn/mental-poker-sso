import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
export async function completeCourseHand(match, table, signal) {
  const end = Date.now() + 15 * 60_000;
  let acted = -1,
    last = "";
  while (Date.now() < end) {
    signal.throwIfAborted();
    const view = await table.getMatch(match.matchId);
    const state = [view.phase, view.street, view.seq, view.pendingMask].join(
      "/",
    );
    if (state !== last) {
      console.log("Coursework hand phase/street/sequence/pending:", state);
      last = state;
    }
    if (view.status === 3) {
      await writeFile(
        new URL(".runtime/game.json", import.meta.url),
        JSON.stringify({
          match: match.matchId,
          table: table.address,
          wallet: view.seats[0],
        }),
      );
      for (const seat of match.seated) await seat.context.close();
      console.log("Coursework settled game ready");
      await new Promise((resolve) =>
        signal.addEventListener("abort", resolve, { once: true }),
      );
      return;
    }
    if (view.phase === 3 && view.seq !== acted) {
      const page = match.seated[view.actorSeat].page;
      const check = page.locator('[data-action="check"]');
      if ((await check.isVisible()) && (await check.isEnabled())) {
        await check.click();
        acted = view.seq;
      }
    }
    await delay(350, undefined, { signal });
  }
  throw Error("Coursework game did not settle within 15 minutes");
}
