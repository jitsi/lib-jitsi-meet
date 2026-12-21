import { CodecMimeType } from '../../service/RTC/CodecMimeType';
import { VideoType } from '../../service/RTC/VideoType';
import { MockPeerConnection, MockRTC } from '../RTC/MockClasses';
import browser from '../browser';
import { nextTick } from '../util/TestUtils';
import JingleSessionPC from '../xmpp/JingleSessionPC';
import { MockChatRoom, MockStropheConnection } from '../xmpp/MockClasses';

import { MockConference, MockLocalTrack, MockParticipant } from './MockClasses';
import { FixedSizeArray, QualityController } from './QualityController';

describe('Codec Selection', () => {
    let qualityController;
    let conference;
    let connection;
    let jingleSession;
    let options;
    let participant1, participant2, participant3;
    let rtc;
    const SID = 'sid12345';
    let tpc;

    beforeEach(() => {
        rtc = new MockRTC();
        conference = new MockConference(rtc);
        connection = new MockStropheConnection();
        jingleSession = new JingleSessionPC(
            SID,
            'peer1',
            'peer2',
            connection,
            { },
            { },
            false,
            false);

        jingleSession.initialize(
            /* ChatRoom */ new MockChatRoom(),
            /* RTC */ rtc,
            /* Signaling layer */ conference._signalingLayer,
            /* options */ { });
        conference.jvbJingleSession = jingleSession;
    });

    afterEach(() => {
        // Dispose the controller after every test so its debounced codec-selection timer, scheduled
        // on USER_JOINED with a real 1s timeout in the blocks that do not use jasmine.clock(), does
        // not fire later and call setVideoCodecs on a torn-down session.
        qualityController?.dispose();
        qualityController = undefined;
    });

    describe('when codec preference list is used in config.js', () => {
        beforeEach(() => {
            options = {
                jvb: {
                    preferenceOrder: [ 'VP9', 'VP8', 'H264' ],
                    screenshareCodec: 'VP9'
                },
                p2p: {}
            };

            qualityController = new QualityController(conference, options);
            jasmine.clock().install();
            spyOn(jingleSession, 'setVideoCodecs');
        });

        afterEach(() => {
            jasmine.clock().uninstall();
        });

        it('and remote endpoints use the new codec selection logic', async () => {
            // Add a second user joining the call.
            participant1 = new MockParticipant('remote-1');
            conference.addParticipant(participant1, [ 'vp9', 'vp8' ]);

            await nextTick(1000);

            expect(jingleSession.setVideoCodecs).toHaveBeenCalledTimes(1);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledWith([ 'vp9', 'vp8' ], 'vp9');

            // Add a third user joining the call with a subset of codecs.
            participant2 = new MockParticipant('remote-2');
            conference.addParticipant(participant2, [ 'vp8' ]);

            // Make p2 leave the call.
            conference.removeParticipant(participant2);

            await nextTick(1000);

            expect(jingleSession.setVideoCodecs).toHaveBeenCalledTimes(2);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledWith([ 'vp9', 'vp8' ], 'vp9');
        });

        it('and remote endpoints use the old codec selection logic (RN)', async () => {
            // Add a second user joining the call.
            participant1 = new MockParticipant('remote-1');
            conference.addParticipant(participant1, null, 'vp8');

            await nextTick(1000);

            expect(jingleSession.setVideoCodecs).toHaveBeenCalledTimes(1);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledWith([ 'vp8' ], 'vp9');

            // Add a third user (newer) to the call.
            participant2 = new MockParticipant('remote-2');
            conference.addParticipant(participant2, [ 'vp9', 'vp8' ]);

            // Make p1 leave the call
            conference.removeParticipant(participant1);

            await nextTick(1000);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledTimes(2);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledWith([ 'vp9', 'vp8' ], 'vp9');
        });
    });

    describe('when deprecated configs are used in config.js', () => {
        beforeEach(() => {
            options = {
                jvb: {
                    preferredCodec: 'VP9',
                    disabledCodec: 'H264'
                },
                p2p: {}
            };

            qualityController = new QualityController(conference, options);
            spyOn(jingleSession, 'setVideoCodecs');
            jasmine.clock().install();
        });

        afterEach(() => {
            jasmine.clock().uninstall();
        });

        it('and remote endpoints use the new codec selection logic', async () => {
            // Add a second user joining the call.
            participant1 = new MockParticipant('remote-1');
            conference.addParticipant(participant1, [ 'vp9', 'vp8', 'h264' ]);

            await nextTick(1000);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledTimes(1);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledWith([ 'vp9', 'vp8' ], undefined);

            // Add a third user joining the call with a subset of codecs.
            participant2 = new MockParticipant('remote-2');
            conference.addParticipant(participant2, [ 'vp8' ]);

            // Make p2 leave the call
            conference.removeParticipant(participant2);

            await nextTick(1000);

            expect(jingleSession.setVideoCodecs).toHaveBeenCalledTimes(2);
        });

        it('and remote endpoint prefers a codec that is locally disabled', async () => {
            // Add a second user joining the call the prefers H.264 and VP8.
            participant1 = new MockParticipant('remote-1');
            conference.addParticipant(participant1, [ 'h264', 'vp8' ]);

            await nextTick(1200);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledWith([ 'vp8' ], undefined);
        });

        it('and remote endpoints use the old codec selection logic (RN)', async () => {
            // Add a second user joining the call.
            participant1 = new MockParticipant('remote-1');
            conference.addParticipant(participant1, null, 'vp8');

            await nextTick(1000);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledTimes(1);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledWith([ 'vp8' ], undefined);

            // Add a third user (newer) to the call.
            participant2 = new MockParticipant('remote-2');
            conference.addParticipant(participant2, [ 'vp9', 'vp8', 'h264' ]);

            // Make p1 leave the call
            conference.removeParticipant(participant1);

            jasmine.clock().tick(1000);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledTimes(2);
        });
    });

    describe('when codec switching is triggered based on outbound-rtp stats', () => {
        beforeEach(() => {
            options = {
                jvb: {
                    preferenceOrder: [ 'AV1', 'VP9', 'VP8' ]
                },
                p2p: {}
            };
            jasmine.clock().install();
            qualityController = new QualityController(conference, options);
            spyOn(jingleSession, 'setVideoCodecs');
        });

        afterEach(() => {
            jasmine.clock().uninstall();
        });

        it('and encode resolution is limited by cpu for camera tracks', async () => {
            const localTrack = new MockLocalTrack('1', 720, VideoType.CAMERA);

            participant1 = new MockParticipant('remote-1');
            conference.addParticipant(participant1, [ 'av1', 'vp9', 'vp8' ]);

            await nextTick(1000);

            expect(jingleSession.setVideoCodecs).toHaveBeenCalledWith([ 'av1', 'vp9', 'vp8' ], undefined);

            participant2 = new MockParticipant('remote-2');
            conference.addParticipant(participant2, [ 'av1', 'vp9', 'vp8' ]);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledTimes(1);

            qualityController.codecController.changeCodecPreferenceOrder(localTrack, 'av1');

            await nextTick(121000);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledWith([ 'vp9', 'av1', 'vp8' ], undefined);

            participant3 = new MockParticipant('remote-3');
            conference.addParticipant(participant3, [ 'av1', 'vp9', 'vp8' ]);

            // Expect the local endpoint to continue sending VP9.
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledWith([ 'vp9', 'av1', 'vp8' ], undefined);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledTimes(3);
        });

        it('and does not change codec if the current codec is already the lowest complexity codec', async () => {
            const localTrack = new MockLocalTrack('1', 720, VideoType.CAMERA);

            qualityController.codecController.codecPreferenceOrder.jvb = [ 'vp8', 'vp9', 'av1' ];

            participant1 = new MockParticipant('remote-1');
            conference.addParticipant(participant1, [ 'av1', 'vp9', 'vp8' ]);

            await nextTick(1000);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledWith([ 'vp8', 'vp9', 'av1' ], undefined);

            participant2 = new MockParticipant('remote-2');
            conference.addParticipant(participant2, [ 'av1', 'vp9', 'vp8' ]);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledWith([ 'vp8', 'vp9', 'av1' ], undefined);

            qualityController.codecController.changeCodecPreferenceOrder(localTrack, 'vp8');

            await nextTick(121000);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledWith([ 'vp8', 'vp9', 'av1' ], undefined);

            participant3 = new MockParticipant('remote-3');
            conference.addParticipant(participant3, [ 'av1', 'vp9', 'vp8' ]);

            // Expect the local endpoint to continue sending VP9.
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledWith([ 'vp8', 'vp9', 'av1' ], undefined);
        });

        it('and switches the screenshare from VP8 to AV1 on desktop', () => {
            const localTrack = new MockLocalTrack('1', 1080, VideoType.DESKTOP);

            spyOn(browser, 'isMobileDevice').and.returnValue(false);

            expect(qualityController.codecController.changeCodecPreferenceOrder(localTrack, 'vp8')).toBe(true);
            expect(qualityController.codecController.screenshareCodec.jvb).toBe('av1');
        });

        it('and does not switch the screenshare to AV1 on mobile', () => {
            const localTrack = new MockLocalTrack('1', 1080, VideoType.DESKTOP);

            spyOn(browser, 'isMobileDevice').and.returnValue(true);

            expect(qualityController.codecController.changeCodecPreferenceOrder(localTrack, 'vp9')).toBe(true);
            expect(qualityController.codecController.screenshareCodec.jvb).toBe('vp8');
            expect(qualityController.codecController.changeCodecPreferenceOrder(localTrack, 'vp8')).toBe(false);
            expect(qualityController.codecController.screenshareCodec.jvb).toBe('vp8');
        });
    });

    describe('when codec switching should be triggered based on outbound-rtp stats', () => {
        beforeEach(() => {
            options = {
                enableAdaptiveMode: true,
                jvb: {
                    preferenceOrder: [ 'AV1', 'VP9', 'VP8' ]
                },
                p2p: {}
            };
            jasmine.clock().install();
            tpc = new MockPeerConnection('tpc-id', false, false);
            qualityController = new QualityController(conference, options);
            spyOn(jingleSession, 'setVideoCodecs');
        });

        afterEach(() => {
            jasmine.clock().uninstall();
        });

        it('and encode resolution is limited by cpu for camera tracks', async () => {
            const localTrack = new MockLocalTrack('1', 720, VideoType.CAMERA);

            participant1 = new MockParticipant('remote-1');
            conference.addParticipant(participant1, [ 'av1', 'vp9', 'vp8' ]);

            await nextTick(1000);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledTimes(1);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledWith([ 'av1', 'vp9', 'vp8' ], undefined);

            participant2 = new MockParticipant('remote-2');
            conference.addParticipant(participant2, [ 'av1', 'vp9', 'vp8' ]);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledTimes(1);

            const sourceStats = {
                avgEncodeTime: 12,
                codec: CodecMimeType.AV1,
                encodeResolution: 360,
                qualityLimitationReason: 'cpu' as any,
                localTrack: localTrack as any,
                timestamp: 1,
                tpc: tpc as any
            };

            qualityController._encodeTimeStats = new Map();
            const data = new FixedSizeArray(10);

            data.add(sourceStats);
            qualityController._encodeTimeStats.set(localTrack.rtcId, data);

            qualityController._performQualityOptimizations(sourceStats);
            await nextTick(60000);

            expect(jingleSession.setVideoCodecs).toHaveBeenCalledWith([ 'vp9', 'av1', 'vp8' ], undefined);

            participant3 = new MockParticipant('remote-3');
            conference.addParticipant(participant3, [ 'av1', 'vp9', 'vp8' ]);

            await nextTick(1000);

            // Expect the local endpoint to continue sending VP9.
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledWith([ 'vp9', 'av1', 'vp8' ], undefined);

            // If the cpu limitation continues to exist, client should switch to vp8.
            const updatedStats = {
                avgEncodeTime: 12,
                codec: CodecMimeType.VP9,
                encodeResolution: 360,
                qualityLimitationReason: 'cpu' as any,
                localTrack: localTrack as any,
                timestamp: 1,
                tpc: tpc as any
            };

            data.add(updatedStats);
            qualityController._performQualityOptimizations(updatedStats);
            await nextTick(60000);

            expect(jingleSession.setVideoCodecs).toHaveBeenCalledWith([ 'vp8', 'vp9', 'av1' ], undefined);
        });

        it('and lowers lastN when a mobile screenshare is already on VP8', () => {
            const localTrack = new MockLocalTrack('1', 1080, VideoType.DESKTOP);
            const sourceStats = {
                avgEncodeTime: 12,
                codec: CodecMimeType.VP8,
                encodeResolution: 720,
                qualityLimitationReason: 'cpu' as any,
                localTrack: localTrack as any,
                timestamp: 1,
                tpc: tpc as any
            };
            const data = new FixedSizeArray(10);

            spyOn(browser, 'isMobileDevice').and.returnValue(true);
            spyOn(qualityController, '_lowerOrRaiseLastN').and.returnValue(true);
            data.add(sourceStats);
            qualityController._encodeTimeStats = new Map();
            qualityController._encodeTimeStats.set(localTrack.rtcId, data);

            qualityController._performQualityOptimizations(sourceStats);

            expect(qualityController._limitedByCpuTimeout).toBeUndefined();
            expect(qualityController._lowerOrRaiseLastN).toHaveBeenCalledWith(true);
        });
    });

    describe('When codec switching should not be triggered based on outbound-rtp stats', () => {
        beforeEach(() => {
            options = {
                enableAdaptiveMode: false,
                jvb: {
                    preferenceOrder: [ 'AV1', 'VP9', 'VP8' ]
                },
                p2p: {}
            };
            jasmine.clock().install();
            tpc = new MockPeerConnection('tpc-id', false, false);
            qualityController = new QualityController(conference, options);
            spyOn(jingleSession, 'setVideoCodecs');
        });

        afterEach(() => {
            jasmine.clock().uninstall();
        });

        it('and the client encounters cpu limitation with high complexity codec', async () => {
            const localTrack = new MockLocalTrack('1', 720, VideoType.CAMERA);
            const sourceStats = {
                avgEncodeTime: 12,
                codec: CodecMimeType.AV1,
                encodeResolution: 360,
                qualityLimitationReason: 'cpu' as any,
                localTrack: localTrack as any,
                timestamp: 1,
                tpc: tpc as any
            };

            qualityController._performQualityOptimizations(sourceStats);
            await nextTick(60000);

            expect(jingleSession.setVideoCodecs).toHaveBeenCalledTimes(0);
        });
    });

    describe('When multiple joins and leaves happen in a quick burst', () => {
        beforeEach(() => {
            options = {
                jvb: {
                    preferenceOrder: [ 'AV1', 'VP9', 'VP8' ],
                    screenshareCodec: 'VP9'
                },
                p2p: {}
            };
            jasmine.clock().install();
            qualityController = new QualityController(conference, options);
            spyOn(jingleSession, 'setVideoCodecs');
        });

        afterEach(() => {
            jasmine.clock().uninstall();
        });

        it('should call setVideoCodecs only once within the same tick', async () => {
            participant1 = new MockParticipant('remote-1');
            conference.addParticipant(participant1, [ 'vp9', 'vp8' ]);

            // Add a third user joining the call with a subset of codecs.
            participant2 = new MockParticipant('remote-2');
            conference.addParticipant(participant2, [ 'vp8' ]);

            // Make p1 and p2 leave the call.
            conference.removeParticipant(participant2);
            conference.removeParticipant(participant1);

            await nextTick(1000);

            expect(jingleSession.setVideoCodecs).toHaveBeenCalledTimes(1);
            expect(jingleSession.setVideoCodecs).toHaveBeenCalledWith([ 'av1', 'vp9', 'vp8' ], 'vp9');
        });
    });

    describe('When the session is p2p', () => {
        let p2pSession;

        beforeEach(() => {
            options = {
                jvb: {
                    preferenceOrder: [ 'AV1', 'VP9', 'VP8' ],
                    screenshareCodec: 'AV1'
                },
                p2p: {
                    preferenceOrder: [ 'VP8', 'VP9' ],
                    screenshareCodec: 'VP9'
                }
            };

            p2pSession = new JingleSessionPC(
                SID,
                'peer1',
                'peer2',
                connection,
                { },
                { },
                /* isP2P */ true,
                /* isInitiator */ false);

            p2pSession.initialize(
                /* ChatRoom */ new MockChatRoom(),
                /* RTC */ rtc,
                /* Signaling layer */ conference._signalingLayer,
                /* options */ { });

            qualityController = new QualityController(conference, options);
            spyOn(p2pSession, 'setVideoCodecs');
        });

        it('uses the p2p preference order and not the jvb one', () => {
            participant1 = new MockParticipant('remote-1');
            conference.addParticipant(participant1, [ 'vp9', 'vp8' ]);

            qualityController.codecController.selectPreferredCodec(p2pSession);

            expect(p2pSession.setVideoCodecs).toHaveBeenCalledWith([ 'vp8', 'vp9' ], 'vp9');
        });
    });

    describe('When VP9 encode is broken on Firefox 154-162', () => {
        let version: number;

        beforeEach(() => {
            spyOn(browser, 'isFirefox').and.returnValue(true);
            spyOn(browser, 'isVersionLessThan').and.callFake(v => version < v);
            spyOn(browser, 'isVersionGreaterThan').and.callFake(v => version > v);
        });

        it('moves VP9 behind VP8 in the jvb list on Firefox 159', () => {
            version = 159;
            qualityController = new QualityController(conference, {
                jvb: { preferenceOrder: [ 'VP9', 'VP8' ] },
                p2p: {}
            });

            const order = qualityController.codecController.getCodecPreferenceList('jvb');

            // Demoted, not removed, so Firefox still receives VP9 from others.
            expect(order).toContain(CodecMimeType.VP9);
            expect(order.indexOf(CodecMimeType.VP8)).toBeLessThan(order.indexOf(CodecMimeType.VP9));
        });

        it('keeps VP9 first in the jvb list on Firefox 163', () => {
            version = 163;
            qualityController = new QualityController(conference, {
                jvb: { preferenceOrder: [ 'VP9', 'VP8' ] },
                p2p: {}
            });

            expect(qualityController.codecController.getCodecPreferenceList('jvb')[0]).toBe(CodecMimeType.VP9);
        });
    });

    describe('When AV1 decode is not supported on Firefox', () => {
        beforeEach(() => {
            spyOn(browser, 'isFirefox').and.returnValue(true);

            // Keep VP9 enabled so its demotion doesn't depend on the version of the browser running the tests.
            spyOn(browser, 'supportsVP9').and.returnValue(true);
        });

        it('removes AV1 from the jvb list on Firefox 156', () => {
            spyOn(browser, 'isVersionEqualTo').and.returnValue(true);
            qualityController = new QualityController(conference, {
                jvb: { preferenceOrder: [ 'AV1', 'VP9', 'VP8' ] },
                p2p: {}
            });

            const order = qualityController.codecController.getCodecPreferenceList('jvb');

            expect(order).not.toContain(CodecMimeType.AV1);
            expect(order).toContain(CodecMimeType.VP9);
        });

        it('keeps AV1 in the jvb list (demoted to the end) on other Firefox versions', () => {
            spyOn(browser, 'isVersionEqualTo').and.returnValue(false);
            qualityController = new QualityController(conference, {
                jvb: { preferenceOrder: [ 'AV1', 'VP9', 'VP8' ] },
                p2p: {}
            });

            const order = qualityController.codecController.getCodecPreferenceList('jvb');

            expect(order).toContain(CodecMimeType.AV1);
            expect(order[order.length - 1]).toBe(CodecMimeType.AV1);
        });

        it('does not remove AV1 from the p2p list on Firefox 156', () => {
            spyOn(browser, 'isVersionEqualTo').and.returnValue(true);
            qualityController = new QualityController(conference, {
                jvb: {},
                p2p: { preferenceOrder: [ 'AV1', 'VP8' ] }
            });

            expect(qualityController.codecController.getCodecPreferenceList('p2p'))
                .toContain(CodecMimeType.AV1);
        });
    });
});
