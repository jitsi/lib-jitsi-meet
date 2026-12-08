/**
 * How a conference recovers the JVB media session when its ICE fails.
 */
export enum MediaRecovery {

    /**
     * Restart ICE, and fail the conference with ICE_FAILED once the restarts run out. They're restored after ICE stays
     * connected for a minute. The default.
     */
    FULL = 'full',

    /**
     * Neither restart ICE nor fail the conference, which stays without media. For example, while the user hears the
     * meeting by phone because the network blocks calls.
     */
    NONE = 'none',

    /**
     * Restart ICE, but don't fail the conference once the restarts run out. They aren't restored, so a user who hears
     * the meeting by phone stops retrying.
     */
    RESTART_ONLY = 'restart-only'
}
