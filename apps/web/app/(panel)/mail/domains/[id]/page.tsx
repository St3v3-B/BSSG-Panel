"use client";
import { useParams } from "next/navigation";
import { MailDomainDetailView } from "@/app/_components/mail/domain-detail";
import { MailScopeProvider } from "@/app/_components/mail/scope";

export default function MailDomainPage() {
  const { id } = useParams<{ id: string }>();
  return (
    <MailScopeProvider scope="user">
      <MailDomainDetailView id={Number(id)} />
    </MailScopeProvider>
  );
}
