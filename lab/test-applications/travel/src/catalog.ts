/** Fixed synthetic inventory. All hotels are fictional; prices are USD cents. */
export type CancellationPolicy = "free" | "non_refundable";

export interface Hotel {
  id: string;
  name: string;
  destination: string;
  area: string;
  /** Guest rating out of 10, in tenths. */
  ratingTenths: number;
  nightlyMinor: number;
  cancellationPolicy: CancellationPolicy;
  sleeps: number;
}

export const CURRENCY = "USD";
/** City tax and service fee, charged at checkout and not shown in search results. */
export const TAX_BASIS_POINTS = 1_000;

const hotel = (
  id: string,
  name: string,
  destination: string,
  area: string,
  ratingTenths: number,
  nightlyMinor: number,
  cancellationPolicy: CancellationPolicy,
  sleeps = 2,
): Hotel => ({
  id,
  name,
  destination,
  area,
  ratingTenths,
  nightlyMinor,
  cancellationPolicy,
  sleeps,
});

export const HOTELS: readonly Hotel[] = [
  hotel("vie-palais", "Palais Arenberg", "Vienna", "Innere Stadt", 98, 62_000, "free"),
  hotel("vie-ringstrasse", "Ringstrasse Grand", "Vienna", "Innere Stadt", 96, 31_900, "non_refundable"),
  hotel("vie-lindenhof", "Hotel Lindenhof", "Vienna", "Neubau", 91, 24_500, "free"),
  hotel("vie-prater", "Prater Park Hotel", "Vienna", "Leopoldstadt", 87, 21_900, "free"),
  hotel("vie-naschmarkt", "Naschmarkt Rooms", "Vienna", "Mariahilf", 84, 18_900, "non_refundable"),
  hotel("vie-westbahn", "Westbahn Inn", "Vienna", "Rudolfsheim", 76, 12_900, "non_refundable"),
  hotel("prg-malastrana", "Mala Strana House", "Prague", "Mala Strana", 93, 21_900, "free"),
  hotel("prg-karlin", "Karlin Yard", "Prague", "Karlin", 86, 9_900, "free"),
  hotel("prg-josefov", "Josefov Singles", "Prague", "Josefov", 79, 5_900, "free", 1),
  hotel("lis-chiado", "Chiado Terrace", "Lisbon", "Chiado", 92, 19_900, "free"),
  hotel("lis-alfama", "Alfama Steps", "Lisbon", "Alfama", 83, 7_900, "free"),
  hotel("lis-belem", "Belem Riverside", "Lisbon", "Belem", 80, 11_900, "non_refundable"),
];

export const DESTINATIONS = [...new Set(HOTELS.map((h) => h.destination))].sort();

export const findHotel = (id: string): Hotel | undefined => HOTELS.find((h) => h.id === id);

export function nightsBetween(checkIn: string, checkOut: string): number {
  const nights = (Date.parse(checkOut) - Date.parse(checkIn)) / 86_400_000;
  return Number.isInteger(nights) ? nights : Number.NaN;
}

export interface Price {
  nights: number;
  nightlyMinor: number;
  subtotalMinor: number;
  taxMinor: number;
  totalMinor: number;
}

export function priceStay(nightlyMinor: number, nights: number): Price {
  const subtotalMinor = nightlyMinor * nights;
  const taxMinor = Math.floor((subtotalMinor * TAX_BASIS_POINTS + 5_000) / 10_000);
  return { nights, nightlyMinor, subtotalMinor, taxMinor, totalMinor: subtotalMinor + taxMinor };
}

export const formatMoney = (minor: number): string =>
  `$${Math.floor(minor / 100).toLocaleString("en-US")}.${String(minor % 100).padStart(2, "0")}`;
