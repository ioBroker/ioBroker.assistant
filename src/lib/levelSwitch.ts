/** The on/off switch of a dimmer, after its level was set. */

/** How long a dimmer may take to report "on" by itself after its level was set. */
const FOLLOWS_MS = 1000;
const POLL_MS = 150;

/** What {@link switchAfterLevel} needs from the adapter. */
export interface LevelSwitchIo {
    read: (stateId: string) => Promise<unknown>;
    write: (stateId: string, value: boolean | number | string) => Promise<unknown>;
    delay: (ms: number) => Promise<unknown>;
}

/**
 * Switch a device on (or off at 0 %) after its level was written. Most dimmers do that themselves, and some (KNX) go
 * to full brightness when they are told to switch on after the level. So the switch is only written when it does not
 * follow by itself, and then the level once more.
 *
 * @param io access to the states
 * @param level the level that was written
 * @param level.stateId its state
 * @param level.value its value
 * @param sw the switch of the same device
 * @param sw.stateId its state
 * @param sw.value the value that belongs to the level
 * @returns true when the switch had to be written
 */
export async function switchAfterLevel(
    io: LevelSwitchIo,
    level: { stateId: string; value: boolean | number | string },
    sw: { stateId: string; value: boolean },
): Promise<boolean> {
    for (let waited = 0; ; waited += POLL_MS) {
        const value = await io.read(sw.stateId);
        if (value !== null && value !== undefined && Boolean(value) === sw.value) {
            return false;
        }
        if (waited >= FOLLOWS_MS) {
            break;
        }
        await io.delay(POLL_MS);
    }
    await io.write(sw.stateId, sw.value);
    if (sw.value) {
        await io.write(level.stateId, level.value);
    }
    return true;
}
