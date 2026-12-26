// SPDX-License-Identifier: GPL-3.0-or-later

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

/** Asks before signing out with answers to imports the server doesn't have. */
export function SignOutQuestion({
  unsaved,
  onStay,
  onSignOut,
}: {
  /** How many would be lost; none keeps the question closed. */
  unsaved: number;
  onStay: () => void;
  onSignOut: () => void;
}) {
  return (
    <AlertDialog open={unsaved > 0} onOpenChange={(open) => !open && onStay()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Sign out with unsaved answers?</AlertDialogTitle>
          <AlertDialogDescription>
            {unsaved === 1
              ? "1 answer of your imports isn't saved."
              : `${unsaved.toLocaleString()} answers of your imports aren't saved.`}{" "}
            Signing out loses {unsaved === 1 ? "it" : "them"}.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Stay signed in</AlertDialogCancel>
          <AlertDialogAction onClick={onSignOut}>Sign out</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
