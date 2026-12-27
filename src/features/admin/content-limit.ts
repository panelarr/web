// SPDX-License-Identifier: GPL-3.0-or-later

import { $api } from "@/api/client";

/** The instance's content limit, which only admins may read. */
export const contentLimitOptions = () => $api.queryOptions("get", "/system/catalog/settings");
