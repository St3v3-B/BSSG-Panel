"use client";
import { useParams } from "next/navigation";
import { DnsZoneView } from "@/app/_components/dns/zone-detail";

export default function DnsZonePage() {
  const { id } = useParams<{ id: string }>();
  return <DnsZoneView id={Number(id)} />;
}
