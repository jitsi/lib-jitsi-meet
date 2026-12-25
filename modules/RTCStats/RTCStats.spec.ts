import Logger from '@jitsi/logger';

import JitsiConference, { IConferenceOptions } from '../../JitsiConference';
import { JitsiConferenceEvents } from '../../JitsiConferenceEvents';
import JitsiConnection from '../../JitsiConnection';
import Listenable from '../util/Listenable';

import rtcStatsSingleton from './RTCStats';
import { RTCStatsEvents } from './RTCStatsEvents';

function createConnection(rtcstatsEnabled?: boolean, rtcstatsEndpoint?: string): JitsiConnection {
    return {
        options: { analytics: { rtcstatsEnabled, rtcstatsEndpoint } }
    } as JitsiConnection;
}

function createConference(
        connection: JitsiConnection,
        analytics?: IConferenceOptions['config']['analytics']
): JitsiConference {
    return Object.assign(new Listenable(), {
        connection,
        getBreakoutRooms: () => undefined,
        getMeetingUniqueId: () => 'meeting-id',
        myUserId: () => 'endpoint-id',
        options: { config: { analytics }, name: 'room' }
    }) as JitsiConference;
}

describe('RTCStats', () => {
    const RTCStats = rtcStatsSingleton.constructor as new () => typeof rtcStatsSingleton;
    let rtcStats: typeof rtcStatsSingleton;
    let trace: Record<string, jasmine.Spy>;
    let connectTrace: jasmine.Spy;

    beforeEach(() => {
        jasmine.clock().install();

        rtcStats = new RTCStats();
        // Skip installing the global WebRTC proxies.
        (rtcStats as any)._initialized = true;

        connectTrace = spyOn(rtcStats, '_connectTrace').and.callFake(() => {
            rtcStats.reset();
            trace = jasmine.createSpyObj('trace', [ 'close', 'identity', 'statsEntry' ]);
            (rtcStats as any)._trace = trace;
            rtcStats._flushPendingStatsEntries();
        });
    });

    afterEach(() => {
        rtcStats.startWithConnection(createConnection(false));
        jasmine.clock().uninstall();
    });

    describe('trace lifecycle', () => {
        let connection: JitsiConnection;

        beforeEach(() => {
            connection = createConnection(true);
            rtcStats.startWithConnection(connection);
        });

        it('closes the trace when the next connection disables rtcstats', () => {
            rtcStats.startWithConnection(createConnection(false));

            expect(trace.close).toHaveBeenCalledTimes(1);
            expect(rtcStats.isTraceAvailable()).toBeFalse();
            expect(connectTrace).toHaveBeenCalledTimes(1);
        });

        it('reuses the connection trace until the conference leaves', () => {
            const conference = createConference(connection, { rtcstatsEnabled: true });

            rtcStats.attachToConference(conference);
            conference.emit(JitsiConferenceEvents.CONFERENCE_JOINED);
            rtcStats.sendStatsEntry(RTCStatsEvents.AUDIO_MUTE_CHANGED_EVENT, null, true);

            expect(connectTrace).toHaveBeenCalledTimes(1);
            expect(trace.close).not.toHaveBeenCalled();
            expect(trace.identity).toHaveBeenCalledWith('identity', null,
                jasmine.objectContaining({ meetingUniqueId: 'meeting-id' }));
            expect(trace.statsEntry).toHaveBeenCalledOnceWith(RTCStatsEvents.AUDIO_MUTE_CHANGED_EVENT, null, true);

            conference.emit(JitsiConferenceEvents.CONFERENCE_LEFT);

            expect(trace.close).toHaveBeenCalledTimes(1);
            expect(rtcStats.isTraceAvailable()).toBeFalse();
        });

        it('opens a new trace for the next conference after leaving', () => {
            const firstConference = createConference(connection, { rtcstatsEnabled: true });
            const nextConference = createConference(connection, { rtcstatsEnabled: true });
            const firstTrace = trace;

            rtcStats.attachToConference(firstConference);
            firstConference.emit(JitsiConferenceEvents.CONFERENCE_JOINED);
            firstConference.emit(JitsiConferenceEvents.CONFERENCE_LEFT);
            rtcStats.attachToConference(nextConference);
            nextConference.emit(JitsiConferenceEvents.CONFERENCE_JOINED);
            rtcStats.sendStatsEntry(RTCStatsEvents.AUDIO_MUTE_CHANGED_EVENT, null, true);

            expect(connectTrace).toHaveBeenCalledTimes(2);
            expect(firstTrace.statsEntry).not.toHaveBeenCalled();
            expect(trace.statsEntry).toHaveBeenCalledOnceWith(RTCStatsEvents.AUDIO_MUTE_CHANGED_EVENT, null, true);
        });

        it('closes the trace when the conference explicitly disables rtcstats', () => {
            rtcStats.attachToConference(createConference(connection, { rtcstatsEnabled: false }));

            expect(trace.close).toHaveBeenCalledTimes(1);
            expect(rtcStats.isTraceAvailable()).toBeFalse();
            expect(connectTrace).toHaveBeenCalledTimes(1);
        });

        it('does not inherit rtcstatsEnabled from the connection or replay disabled events', () => {
            const conference = createConference(connection);
            const firstTrace = trace;

            rtcStats.attachToConference(conference);
            conference.emit(JitsiConferenceEvents.CONFERENCE_JOINED);

            expect(firstTrace.close).toHaveBeenCalledTimes(1);
            expect(rtcStats.isTraceAvailable()).toBeFalse();

            rtcStats.sendStatsEntry(RTCStatsEvents.AUDIO_MUTE_CHANGED_EVENT, null, true);
            rtcStats.startWithConnection(createConnection(true));

            expect(firstTrace.statsEntry).not.toHaveBeenCalled();
            expect(trace.statsEntry).not.toHaveBeenCalled();
        });

        it('resumes sending stats when the next conference enables rtcstats', () => {
            const nextConference = createConference(connection, { rtcstatsEnabled: true });
            const firstTrace = trace;

            rtcStats.attachToConference(createConference(connection, { rtcstatsEnabled: false }));
            rtcStats.attachToConference(nextConference);

            expect(rtcStats.isTraceAvailable()).toBeFalse();
            expect(connectTrace).toHaveBeenCalledTimes(1);

            nextConference.emit(JitsiConferenceEvents.CONFERENCE_JOINED);
            rtcStats.sendStatsEntry(RTCStatsEvents.AUDIO_MUTE_CHANGED_EVENT, null, true);

            expect(rtcStats.isTraceAvailable()).toBeTrue();
            expect(connectTrace).toHaveBeenCalledTimes(2);
            expect(firstTrace.statsEntry).not.toHaveBeenCalled();
            expect(trace.statsEntry).toHaveBeenCalledOnceWith(RTCStatsEvents.AUDIO_MUTE_CHANGED_EVENT, null, true);
        });
    });

    describe('stats collection', () => {
        it('stays disabled when neither connection nor conference enables rtcstats', () => {
            const connection = createConnection();
            const conference = createConference(connection);

            rtcStats.startWithConnection(connection);
            rtcStats.attachToConference(conference);
            conference.emit(JitsiConferenceEvents.CONFERENCE_JOINED);

            expect(connectTrace).not.toHaveBeenCalled();
            expect(rtcStats.isTraceAvailable()).toBeFalse();
        });

        it('discards pending entries when rtcstats is disabled', () => {
            rtcStats.sendStatsEntry(RTCStatsEvents.GET_USER_MEDIA_ERROR_EVENT, null, { name: 'NotAllowedError' });
            rtcStats.startWithConnection(createConnection(false));
            rtcStats.startWithConnection(createConnection(true));

            expect(rtcStats.isTraceAvailable()).toBeTrue();
            expect(trace.statsEntry).not.toHaveBeenCalled();
        });

        it('does not buffer entries while rtcstats is disabled', () => {
            rtcStats.startWithConnection(createConnection(false));
            rtcStats.sendStatsEntry(RTCStatsEvents.AUDIO_MUTE_CHANGED_EVENT, null, true);
            rtcStats.sendStatsEntry(RTCStatsEvents.VIDEO_MUTE_CHANGED_EVENT, null, true);
            rtcStats.startWithConnection(createConnection(true));

            expect(rtcStats.isTraceAvailable()).toBeTrue();
            expect(trace.statsEntry).not.toHaveBeenCalled();
        });

        it('preserves entries collected before the first connection', () => {
            const error = { name: 'NotAllowedError' };

            rtcStats.sendStatsEntry(RTCStatsEvents.GET_USER_MEDIA_ERROR_EVENT, null, error);
            rtcStats.startWithConnection(createConnection(true));

            expect(trace.statsEntry).toHaveBeenCalledOnceWith(RTCStatsEvents.GET_USER_MEDIA_ERROR_EVENT, null, error);
        });
    });

    describe('WebSocket endpoint after a disabled conference', () => {
        let connection: JitsiConnection;
        let webSocket: jasmine.Spy;

        beforeEach(() => {
            // Exercise the real connection code; only replace the network socket.
            connectTrace.and.callThrough();
            webSocket = spyOn(window, 'WebSocket').and.returnValue(jasmine.createSpyObj('WebSocket', [ 'close' ]));
            connection = createConnection(true, 'wss://stats.example.test/prefix');

            rtcStats.startWithConnection(connection);
            rtcStats.attachToConference(createConference(connection, { rtcstatsEnabled: false }));
            webSocket.calls.reset();
        });

        it('stays disabled when the conference specifies only an endpoint', () => {
            const conference = createConference(connection, { rtcstatsEndpoint: 'wss://other.example.test' });

            rtcStats.attachToConference(conference);
            conference.emit(JitsiConferenceEvents.CONFERENCE_JOINED);

            expect(webSocket).not.toHaveBeenCalled();
            expect(rtcStats.isTraceAvailable()).toBeFalse();
        });

        it('inherits the connection endpoint when the conference enables rtcstats', () => {
            const conference = createConference(connection, { rtcstatsEnabled: true });

            rtcStats.attachToConference(conference);
            conference.emit(JitsiConferenceEvents.CONFERENCE_JOINED);

            expect(webSocket).toHaveBeenCalledTimes(1);
            expect(webSocket.calls.mostRecent().args[0].split('?')[0]).toBe('wss://stats.example.test/prefix/room');
        });

        it('prefers the conference endpoint over the connection endpoint', () => {
            const conference = createConference(connection, {
                rtcstatsEnabled: true,
                rtcstatsEndpoint: 'wss://other.example.test'
            });

            rtcStats.attachToConference(conference);
            conference.emit(JitsiConferenceEvents.CONFERENCE_JOINED);

            expect(webSocket).toHaveBeenCalledTimes(1);
            expect(webSocket.calls.mostRecent().args[0].split('?')[0]).toBe('wss://other.example.test/room');
        });
    });

    describe('log collection', () => {
        const logger = Logger.getUntrackedLogger('RTCStats.spec');

        it('does not collect logs until log collection is requested', () => {
            rtcStats.startWithConnection(createConnection(true));
            logger.info('collection not requested');
            rtcStats.reset();

            expect(trace.statsEntry).not.toHaveBeenCalled();
        });

        it('preserves logs collected before the first connection', () => {
            rtcStats.initLogCollection();
            logger.info('before first connection');

            rtcStats.startWithConnection(createConnection(true));

            expect(trace.statsEntry).toHaveBeenCalledOnceWith(RTCStatsEvents.LOG_EVENT, null, [
                jasmine.objectContaining({ text: jasmine.stringMatching(/before first connection/) })
            ]);
        });

        it('does not forward logs from a disabled conference to the next connection', () => {
            const connection = createConnection(true);

            rtcStats.initLogCollection();
            rtcStats.startWithConnection(connection);
            const firstTrace = trace;

            rtcStats.attachToConference(createConference(connection, { rtcstatsEnabled: false }));
            logger.info('while disabled');
            rtcStats.startWithConnection(createConnection(true));
            rtcStats.reset();

            expect(firstTrace.statsEntry).not.toHaveBeenCalled();
            expect(trace.statsEntry).not.toHaveBeenCalled();
        });

        it('resumes collecting logs on the next enabled connection', () => {
            const connection = createConnection(true);

            rtcStats.initLogCollection();
            rtcStats.startWithConnection(connection);
            rtcStats.attachToConference(createConference(connection, { rtcstatsEnabled: false }));
            rtcStats.startWithConnection(createConnection(true));

            logger.info('second connection');
            rtcStats.reset();

            expect(trace.statsEntry).toHaveBeenCalledOnceWith(RTCStatsEvents.LOG_EVENT, null, [
                jasmine.objectContaining({ text: jasmine.stringMatching(/second connection/) })
            ]);
        });

        it('discards pending logs and cancels their scheduled flush when rtcstats is disabled', () => {
            rtcStats.initLogCollection();
            logger.info('pending before disable');
            rtcStats.startWithConnection(createConnection(false));
            rtcStats.startWithConnection(createConnection(true));
            jasmine.clock().tick(30000);

            expect(trace.statsEntry).not.toHaveBeenCalled();
        });

        it('keeps the configured batch size when collection resumes on the same connection', () => {
            const connection = createConnection(true);
            const nextConference = createConference(connection, { rtcstatsEnabled: true });

            rtcStats.initLogCollection(1);
            logger.info('cached before disable');
            rtcStats.startWithConnection(connection);
            rtcStats.attachToConference(createConference(connection, { rtcstatsEnabled: false }));
            rtcStats.initLogCollection();
            logger.info('while disabled');
            rtcStats.attachToConference(nextConference);
            nextConference.emit(JitsiConferenceEvents.CONFERENCE_JOINED);

            logger.info('after re-enabling');

            expect(trace.statsEntry).toHaveBeenCalledOnceWith(RTCStatsEvents.LOG_EVENT, null, [
                jasmine.objectContaining({ text: jasmine.stringMatching(/after re-enabling/) })
            ]);
        });
    });
});
