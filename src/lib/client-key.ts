/**
 * Makes a create safe to resend. The web form sends one `client_key` per attempt; the record that
 * attempt saved is returned for every repeat instead of saving another. Callers skip this when no key
 * was sent, so a client without one behaves exactly as before.
 *
 * `lookup` runs first (the common repeat: the first save finished). Two sends in flight at once both
 * miss it and race: the unique index lets one commit and fails the other. Usually that is P2002 on
 * client_key, but the loser can also trip a guard that the winner's commit just changed (the last birds
 * in a house, the last of a bill's balance) and fail with a 409 or 400 first. Either way, if a record
 * with this key now exists the send was a repeat, so it is returned; otherwise the original error stands.
 * Callers run this inside their try, so that error still reaches handlePrismaWriteError.
 */
export async function findByClientKey<T>(
    lookup: () => Promise<T | null>,
    create: () => Promise<T>,
): Promise<T> {
    const existing = await lookup();
    if (existing) return existing;
    try {
        return await create();
    } catch (err) {
        const winner = await lookup();
        if (!winner) throw err;
        return winner;
    }
}
