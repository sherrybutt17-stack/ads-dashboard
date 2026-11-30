/**
 * The product's name, in one place.
 *
 * Verispend is the product. Growth Guild LLC is the company that runs it, and
 * Growth Guild is also one agency on it, so "Growth Guild" still appears where
 * it means one of those two, never where it means the product.
 *
 * 🔴 Three places keep "Growth Guild" until Google approves the Google Ads
 * connection: the /about page, the privacy and terms pages (all three under
 * `src/app/(public)`), and the app name on Google's consent screen, which is
 * set in Google Cloud, not here. Google's review checks those three against
 * each other and passed them on 1 Oct 2026; renaming them mid-review reopens
 * it. Switch them together once it is approved. The legal company name stays
 * in the legal text for good.
 */
export const PRODUCT_NAME = "Verispend";
