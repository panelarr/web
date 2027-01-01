// SPDX-License-Identifier: GPL-3.0-or-later

import { type ComponentProps, lazy, Suspense } from "react";

const load = () => import("./source-order-ui");
const Order = lazy(() => load().then((m) => ({ default: m.SourceOrder })));
const First = lazy(() => load().then((m) => ({ default: m.UseSourceFirst })));
const Note = lazy(() => load().then((m) => ({ default: m.DownloadNote })));

export const SourceOrder = (props: ComponentProps<typeof Order>) => (
  <Suspense>
    <Order {...props} />
  </Suspense>
);

export const UseSourceFirst = (props: ComponentProps<typeof First>) => (
  <Suspense>
    <First {...props} />
  </Suspense>
);

export const DownloadNote = (props: ComponentProps<typeof Note>) => (
  <Suspense>
    <Note {...props} />
  </Suspense>
);
