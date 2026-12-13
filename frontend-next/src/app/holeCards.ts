// Locally decrypted own hole cards, bound to the wallet they belong to.
//
// A wallet switch (Session.changed) must not leave the previous wallet's hidden
// cards on screen, and a refresh or decryption started for the previous wallet
// must not write its cards or seat back after the switch. Every async step
// takes a Ticket at its start and may only commit while the ticket is current;
// reset() invalidates all outstanding tickets and drops the cards at once.
import { getAddress, type Address } from "viem";

export interface Ticket {
  readonly generation: number;
  readonly owner: Address | undefined;
}

export class HoleCards {
  #generation = 0;
  #owner: Address | undefined;
  #cards = new Map<number, number>();

  constructor(owner?: Address) {
    this.#owner = owner === undefined ? undefined : getAddress(owner);
  }

  get owner(): Address | undefined {
    return this.#owner;
  }

  /** Forget every card and invalidate every outstanding ticket. */
  reset(owner: Address | undefined): void {
    this.#generation++;
    this.#owner = owner === undefined ? undefined : getAddress(owner);
    this.#cards = new Map();
  }

  ticket(): Ticket {
    return { generation: this.#generation, owner: this.#owner };
  }

  current(ticket: Ticket): boolean {
    return ticket.generation === this.#generation && ticket.owner === this.#owner;
  }

  /** Stores a card only if `ticket` is still current; returns whether it was stored. */
  set(ticket: Ticket, index: number, card: number): boolean {
    if (!this.current(ticket)) return false;
    this.#cards.set(index, card);
    return true;
  }

  has(index: number): boolean {
    return this.#cards.has(index);
  }

  get(index: number): number | undefined {
    return this.#cards.get(index);
  }

  get size(): number {
    return this.#cards.size;
  }
}
