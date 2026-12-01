/**
 * A list in extension storage with serialized read-modify-write steps, so an event arriving
 * during a run can't overwrite what the run removes, or the other way round. Pages may append to a
 * list from their own context; a run removes the entries it handled. Used for the modules' queues
 * of user actions (history removals, recently closed tabs to remove).
 */
import type { WxtBrowser } from 'wxt/browser';
import type { z } from 'zod';

type Area = 'local' | 'session';

export class StoredList<T> {
  readonly #browser: WxtBrowser;
  readonly #area: Area;
  readonly #key: string;
  readonly #schema: z.ZodType<T[]>;
  readonly #max: number;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(
    browser: WxtBrowser,
    area: Area,
    key: string,
    schema: z.ZodType<T[]>,
    max = Number.POSITIVE_INFINITY,
  ) {
    this.#browser = browser;
    this.#area = area;
    this.#key = key;
    this.#schema = schema;
    this.#max = max;
  }

  read(): Promise<T[]> {
    return this.#run(() => this.#read());
  }

  add(items: readonly T[]): Promise<void> {
    return this.#run(async () => {
      const list = [...(await this.#read()), ...items];
      await this.#write(list.slice(-this.#max));
    });
  }

  /** Remove the entries `handled` says were handled; entries added since stay. */
  remove(handled: (item: T) => boolean): Promise<void> {
    return this.#run(async () => {
      const list = await this.#read();
      const kept = list.filter((item) => !handled(item));
      // No write when nothing changed: every write fires `storage.onChanged`, which asks for a run.
      if (kept.length !== list.length) await this.#write(kept);
    });
  }

  async #read(): Promise<T[]> {
    const raw = (await this.#browser.storage[this.#area].get(this.#key))[this.#key];
    const parsed = this.#schema.safeParse(raw ?? []);
    return parsed.success ? parsed.data : [];
  }

  async #write(list: T[]): Promise<void> {
    if (list.length === 0) await this.#browser.storage[this.#area].remove(this.#key);
    else await this.#browser.storage[this.#area].set({ [this.#key]: list });
  }

  #run<R>(step: () => Promise<R>): Promise<R> {
    const next = this.#tail.then(step, step);
    this.#tail = next.catch(() => undefined);
    return next;
  }
}
