// SPDX-License-Identifier: GPL-3.0-or-later

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { toast } from "sonner";
import { $api } from "@/api/client";
import { isApiError } from "@/api/errors";
import type { components } from "@/api/schema.gen";
import { Field } from "@/components/form";
import { NativeSelect } from "@/components/native-select";
import { ErrorAlert, Loading } from "@/components/states";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { contentLimitOptions } from "./content-limit";
import { CONTENT_RATINGS, type ContentRating, ratingLabel } from "./grants";

type Settings = components["schemas"]["CatalogSettings"];

const same = (a: Settings, b: Settings) =>
  a.max_content_rating === b.max_content_rating && a.hide_unrated === b.hide_unrated;

/** No answer, or none from the server itself: it may have saved all the same. */
const unanswered = (error: unknown) => !isApiError(error) || error.status < 400 || error.status >= 500;

function savedMessage({ max_content_rating: max, hide_unrated: hide }: Settings) {
  if (max) {
    const unrated = hide ? ", and nothing without a rating," : "";
    return `Nothing above ${ratingLabel(max).toLowerCase()}${unrated} is shown now.`;
  }
  return hide ? "Entries without a rating are hidden now." : "There is no content limit now.";
}

/** The highest content rating the whole instance shows. */
export function ContentLimitCard() {
  const settings = useQuery({ ...contentLimitOptions(), refetchOnWindowFocus: "always" });
  return (
    <Card className="self-start">
      <CardHeader>
        <CardTitle>Content limit</CardTitle>
        <CardDescription>
          What the catalogue shows anyone, admins included: search, browsing, links, imports and duplicates. Works
          already in a library stay there. Nothing is deleted.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3">
        {settings.error ? <ErrorAlert error={settings.error} onRetry={() => void settings.refetch()} /> : null}
        {settings.data ? <ContentLimitForm saved={settings.data} /> : settings.isPending ? <Loading /> : null}
      </CardContent>
    </Card>
  );
}

function ContentLimitForm({ saved }: { saved: Settings }) {
  const id = useId();
  const queryClient = useQueryClient();
  const [value, setValue] = useState<Settings>(saved);
  // Another admin's change, once read, replaces what is shown. The form stays, and focus with it.
  const [seen, setSeen] = useState(saved);
  if (!same(seen, saved)) {
    setSeen(saved);
    setValue(saved);
  }
  const done = (answer: Settings) => {
    queryClient.setQueryData(contentLimitOptions().queryKey, answer);
    // What the catalogue shows changed: read everything again.
    void queryClient.invalidateQueries();
    toast.success(savedMessage(answer));
  };
  const save = $api.useMutation("put", "/system/catalog/settings", {
    onSuccess: done,
    onError: async (error, { body }) => {
      if (!unanswered(error)) return;
      // Ask what it has now.
      const now = await queryClient.fetchQuery({ ...contentLimitOptions(), staleTime: 0 }).catch(() => undefined);
      if (now && same(now, body)) {
        save.reset();
        done(now);
      }
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!save.isPending) save.mutate({ body: value });
  };
  return (
    <form className="grid gap-4" onSubmit={submit}>
      <Field label="Show up to">
        {(aria) => (
          <NativeSelect
            {...aria}
            value={value.max_content_rating ?? ""}
            onChange={(e) => {
              const max = e.target.value as ContentRating | "";
              setValue({ hide_unrated: value.hide_unrated, ...(max ? { max_content_rating: max } : {}) });
            }}
          >
            <option value="">No limit</option>
            {CONTENT_RATINGS.map((rating) => (
              <option key={rating.id} value={rating.id}>
                {ratingLabel(rating.id).replace(/ \(.*/, "")}
              </option>
            ))}
          </NativeSelect>
        )}
      </Field>
      <div className="flex items-start gap-3">
        <Checkbox
          id={id}
          checked={value.hide_unrated}
          onCheckedChange={(on) => setValue({ ...value, hide_unrated: on === true })}
          aria-describedby={`${id}-help`}
          className="mt-0.5"
        />
        <div className="grid gap-1">
          <Label htmlFor={id}>Hide works without a rating</Label>
          <p id={`${id}-help`} className="text-sm text-muted-foreground">
            Many entries have none. Hides them outside a user's own library. Rated works may still be read from sources
            without a rating, though users can't search those or add from them.
          </p>
        </div>
      </div>
      {save.error ? (
        <ErrorAlert
          error={save.error}
          title={unanswered(save.error) ? "No answer: it may not have been saved" : "Not saved"}
        />
      ) : null}
      {/* Not disabled while saving: that would drop the keyboard's focus. */}
      <Button type="submit" className="justify-self-start aria-disabled:opacity-50" aria-disabled={save.isPending}>
        {save.isPending ? <Loader2 className="animate-spin" aria-hidden /> : null}
        Save
      </Button>
    </form>
  );
}
