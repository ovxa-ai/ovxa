"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import type { SubmitEvent } from "react";
import { Logo } from "@/components/logo";
import { Button, Field, INPUT } from "@/components/ui";
import { text } from "@/lib/form";
import { api, ApiError, errorMessage, forgetOrganization, unwrap } from "@/lib/api";

export default function LoginPage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const signIn = useMutation({
    mutationFn: (body: { email: string; password: string }) => unwrap(api.POST("/api/v1/auth/login", { body })),
    onSuccess: () => {
      forgetOrganization();
      queryClient.clear();
      router.replace("/");
    },
  });
  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    signIn.mutate({ email: text(form, "email"), password: text(form, "password") });
  };
  const refused = signIn.error instanceof ApiError && signIn.error.status === 401;
  return (
    <main className="grid min-h-screen place-items-center px-6">
      <div className="w-full max-w-80">
        <Logo />
        <h1 className="mt-8 text-xl font-semibold tracking-tight">Sign in to Agent Lab</h1>
        <form onSubmit={submit} className="mt-6 grid gap-4">
          <Field label="Email">
            <input className={INPUT} name="email" type="email" autoComplete="username" required autoFocus />
          </Field>
          <Field
            label="Password"
            error={
              signIn.error ? (refused ? "The email or password is incorrect." : errorMessage(signIn.error)) : undefined
            }
          >
            <input className={INPUT} name="password" type="password" autoComplete="current-password" required />
          </Field>
          <Button type="submit" variant="primary" disabled={signIn.isPending}>
            {signIn.isPending ? "Signing in…" : "Sign in"}
          </Button>
        </form>
        <p className="mt-6 text-xs text-soft">
          Running locally? Use demo@ovxa.local with the OVXA_DEMO_PASSWORD from your .env file.
        </p>
      </div>
    </main>
  );
}
