import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import SelectsClient from "@/components/selects/SelectsClient";
import { getUserWithTimeout } from "@/lib/supabase/withTimeout";

export const metadata: Metadata = {
  title: "Selects",
  description: "Your most considered records, curated and shared.",
  robots: { index: false, follow: false },
};

export const dynamic = "force-dynamic";

export default async function SelectsPage({
  searchParams,
}: {
  searchParams: Promise<{ success?: string }>;
}) {
  const supabase = await createClient();
  const user = await getUserWithTimeout(supabase);
  if (!user) redirect("/login");

  const { success: successParam } = await searchParams;
  const paymentSuccess =
    successParam === "subscription" || successParam === "donation" ? successParam : null;

  const emailPrefix = (user.email ?? "").split("@")[0] || "user";
  const { data: profile } = await (supabase as any)
    .from("profiles")
    .select("username, display_name, avatar_url, role, is_supporter, is_donor")
    .eq("id", user.id)
    .maybeSingle() as { data: { username: string | null; display_name: string | null; avatar_url: string | null; role: string | null; is_supporter: boolean | null; is_donor: boolean | null } | null };

  const autoGen = `${emailPrefix}_${user.id.slice(0, 6)}`;
  const rawUsername = profile?.username ?? null;
  const username = (rawUsername && rawUsername !== autoGen)
    ? rawUsername
    : (profile?.display_name?.trim() || emailPrefix);
  const displayLabel = profile?.display_name?.trim() || username;
  const avatarUrl    = profile?.avatar_url ?? null;
  const isAdmin      = profile?.role === "admin";
  const isSubscriber = !!profile?.is_supporter;
  const isDonor      = !!profile?.is_donor;

  return (
    <SelectsClient
      username={username}
      displayLabel={displayLabel}
      avatarUrl={avatarUrl}
      isAdmin={isAdmin}
      isOwner={true}
      isSubscriber={isSubscriber}
      isDonor={isDonor}
      userId={user.id}
      success={paymentSuccess}
    />
  );
}
