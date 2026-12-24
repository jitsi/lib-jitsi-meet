import JitsiConference from '../../JitsiConference';
import { JitsiConferenceEvents } from '../../JitsiConferenceEvents';
import JitsiConnection from '../../JitsiConnection';
import Listenable from '../util/Listenable';

import RTCStats from './RTCStats';
import { RTCStatsEvents } from './RTCStatsEvents';

describe('RTCStats', () => {
    const conference = (rtcstatsEnabled: boolean) => Object.assign(new Listenable(), {
        getBreakoutRooms: () => undefined,
        getMeetingUniqueId: () => 'meeting-id',
        myUserId: () => 'endpoint-id',
        options: { config: { analytics: { rtcstatsEnabled } } }
    }) as JitsiConference;

    const connection = (rtcstatsEnabled: boolean) => ({
        options: { analytics: { rtcstatsEnabled } }
    } as JitsiConnection);

    const createRTCStats = () => {
        const traces: Record<string, jasmine.Spy>[] = [];

        // Isolate the singleton state and skip installing the global WebRTC proxies
        const rtcStats = Reflect.construct(RTCStats.constructor, []) as typeof RTCStats;

        (rtcStats as any)._initialized = true;

        spyOn(rtcStats, '_connectTrace').and.callFake(() => {
            const trace = jasmine.createSpyObj('trace', [ 'close', 'identity', 'statsEntry' ]);

            traces.push(trace);
            (rtcStats as any)._trace = trace;
            rtcStats._flushPendingStatsEntries();
        });

        return { rtcStats, traces };
    };

    const startWithEnabledConnection = () => {
        const { rtcStats, traces } = createRTCStats();

        rtcStats.startWithConnection(connection(true));
        expect(rtcStats.isTraceAvailable()).toBeTrue();

        return { rtcStats, traces };
    };

    it('closes the existing trace when the next connection disables rtcstats', () => {
        const { rtcStats, traces } = startWithEnabledConnection();

        rtcStats.startWithConnection(connection(false));
        expect(traces[0].close).toHaveBeenCalledTimes(1);
        expect(rtcStats.isTraceAvailable()).toBeFalse();
        expect(traces.length).toBe(1);
    });

    it('closes the existing trace when the conference disables rtcstats', () => {
        const { rtcStats, traces } = startWithEnabledConnection();

        rtcStats.attachToConference(conference(false));
        expect(traces[0].close).toHaveBeenCalledTimes(1);
        expect(rtcStats.isTraceAvailable()).toBeFalse();
        expect(traces.length).toBe(1);
    });

    it('discards pending entries when rtcstats is disabled', () => {
        const { rtcStats, traces } = createRTCStats();

        rtcStats.sendStatsEntry(RTCStatsEvents.GET_USER_MEDIA_ERROR_EVENT, null, { name: 'NotAllowedError' });
        rtcStats.startWithConnection(connection(false));
        rtcStats.startWithConnection(connection(true));

        expect(rtcStats.isTraceAvailable()).toBeTrue();
        expect(traces[0].statsEntry).not.toHaveBeenCalled();
    });

    it('does not buffer stats entries while rtcstats is disabled', () => {
        const { rtcStats, traces } = createRTCStats();

        rtcStats.startWithConnection(connection(false));
        rtcStats.sendStatsEntry(RTCStatsEvents.AUDIO_MUTE_CHANGED_EVENT, null, true);
        rtcStats.sendStatsEntry(RTCStatsEvents.VIDEO_MUTE_CHANGED_EVENT, null, true);
        rtcStats.startWithConnection(connection(true));

        expect(rtcStats.isTraceAvailable()).toBeTrue();
        expect(traces[0].statsEntry).not.toHaveBeenCalled();
    });

    it('resumes sending stats when the next conference enables rtcstats on the same connection', () => {
        const { rtcStats, traces } = startWithEnabledConnection();
        const nextConference = conference(true);

        rtcStats.attachToConference(conference(false));
        expect(traces[0].close).toHaveBeenCalledTimes(1);
        expect(rtcStats.isTraceAvailable()).toBeFalse();

        rtcStats.attachToConference(nextConference);
        expect(traces.length).toBe(1);

        nextConference.emit(JitsiConferenceEvents.CONFERENCE_JOINED);
        expect(rtcStats.isTraceAvailable()).toBeTrue();
        expect(traces.length).toBe(2);

        rtcStats.sendStatsEntry(RTCStatsEvents.AUDIO_MUTE_CHANGED_EVENT, null, true);
        expect(traces[0].statsEntry).not.toHaveBeenCalled();
        expect(traces[1].statsEntry).toHaveBeenCalledOnceWith(RTCStatsEvents.AUDIO_MUTE_CHANGED_EVENT, null, true);
    });

    it('preserves stats entries collected before the first connection', () => {
        const { rtcStats, traces } = createRTCStats();
        const error = { name: 'NotAllowedError' };

        rtcStats.sendStatsEntry(RTCStatsEvents.GET_USER_MEDIA_ERROR_EVENT, null, error);
        rtcStats.startWithConnection(connection(true));

        expect(traces[0].statsEntry).toHaveBeenCalledOnceWith(RTCStatsEvents.GET_USER_MEDIA_ERROR_EVENT, null, error);
    });
});
