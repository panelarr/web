// SPDX-License-Identifier: GPL-3.0-or-later

import type { Page } from "@playwright/test";

/** A pause, as someone who reads makes it: a busy machine draws late, so it's counted in frames. */
export const pause = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((done) => {
        let left = 45;
        const drawn = () => (left-- > 0 ? requestAnimationFrame(drawn) : done());
        drawn();
      }),
  );
