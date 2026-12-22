import type { Metadata } from "next";
import { CartView } from "@/components/cart-view";
import { cloverSlugs } from "@/lib/clover";
export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Your bag | KUEST", robots: { index: false, follow: false }, alternates: { canonical: "/cart" } };
export default function CartPage() {
  const availableSlugs = cloverSlugs();
  return <CartView availableSlugs={availableSlugs} />;
}
