import type { Metadata } from "next";
import { createClient } from "@/lib/supabase/server";
import AboutClient from "@/components/about/AboutClient";
import { getUserWithTimeout } from "@/lib/supabase/withTimeout";

export const metadata: Metadata = {
  title: "FAQs & Contact",
  description: "Frequently asked questions and contact information for rekōdo.",
  alternates: { canonical: "https://rekodo.co/about" },
  openGraph: {
    title: "FAQs & Contact — rekōdo",
    description: "Frequently asked questions and contact information for rekōdo.",
    url: "https://rekodo.co/about",
  },
};

export default async function AboutPage() {
  const supabase = await createClient();
  const user = await getUserWithTimeout(supabase);

  let username: string | null = null;
  let displayLabel: string | null = null;
  let avatarUrl: string | null = null;

  if (user) {
    const emailPrefix = (user.email ?? "").split("@")[0] || "user";
    const { data: profile } = await supabase
      .from("profiles")
      .select("username, display_name, avatar_url")
      .eq("id", user.id)
      .maybeSingle();

    const autoGen = `${emailPrefix}_${user.id.slice(0, 6)}`;
    const raw = profile?.username ?? null;
    username     = (raw && raw !== autoGen) ? raw : (profile?.display_name?.trim() || emailPrefix);
    displayLabel = profile?.display_name?.trim() || username;
    avatarUrl    = profile?.avatar_url ?? null;
  }

  return (
    <AboutClient
      username={username}
      displayLabel={displayLabel}
      avatarUrl={avatarUrl}
    />
  );
}
