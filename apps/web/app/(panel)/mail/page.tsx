"use client";
import { MailScopeProvider } from "@/app/_components/mail/scope";
import { MyMailPage } from "@/app/_components/mail/my-mail";

export default function MailPage() {
  return (
    <MailScopeProvider scope="user">
      <MyMailPage />
    </MailScopeProvider>
  );
}
