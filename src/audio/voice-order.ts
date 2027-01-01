/** Pure catalog ordering for the voices dialog: active, favorites, then the rest. */

type OrderableOffer = { id: string; speakers?: readonly { id: string }[] };

function voiceRank(id: string, active: string | undefined, favorites: ReadonlySet<string>): number {
  if (active !== undefined && id === active) return 0;
  if (favorites.has(id)) return 1;
  return 2;
}

function offerRank(
  offer: OrderableOffer,
  active: string | undefined,
  favorites: ReadonlySet<string>,
): number {
  let rank = voiceRank(offer.id, active, favorites);
  for (const speaker of offer.speakers ?? []) {
    rank = Math.min(rank, voiceRank(speaker.id, active, favorites));
  }
  return rank;
}

function stableOrder<T>(items: readonly T[], rank: (item: T) => number): T[] {
  return items
    .map((item, index) => ({ item, index, rank: rank(item) }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map((entry) => entry.item);
}

/**
 * Orders catalog offers without copying them, so `<For>` keeps DOM identity:
 * the offer containing the active voice, then favorite offers, then the rest.
 */
export function orderVoices<T extends OrderableOffer>(
  offers: readonly T[],
  active: string | undefined,
  favorites: readonly string[],
): T[] {
  const favoriteSet = new Set(favorites);
  return stableOrder(offers, (offer) => offerRank(offer, active, favoriteSet));
}

/** Orders the voices inside one offer the same way: active, favorites, then the rest. */
export function orderSpeakers<T extends { id: string }>(
  speakers: readonly T[],
  active: string | undefined,
  favorites: readonly string[],
): T[] {
  const favoriteSet = new Set(favorites);
  return stableOrder(speakers, (speaker) => voiceRank(speaker.id, active, favoriteSet));
}
