"use client";

import { useState } from "react";
import { Button, InlineError } from "./ui";

export function ScenarioEditor({
  initial,
  submit,
  pending,
  error,
  onSubmit,
}: {
  initial: string;
  submit: string;
  pending: boolean;
  error: unknown;
  onSubmit: (source: string) => void;
}) {
  const [source, setSource] = useState(initial);
  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(source);
      }}
    >
      <textarea
        aria-label="Scenario definition"
        className="h-[46vh] w-full resize-y rounded-md border bg-bg p-3 font-mono text-xs leading-5"
        spellCheck={false}
        value={source}
        onChange={(e) => setSource(e.target.value)}
      />
      <InlineError error={error} />
      <Button type="submit" variant="primary" className="justify-self-end" disabled={pending}>
        {submit}
      </Button>
    </form>
  );
}
