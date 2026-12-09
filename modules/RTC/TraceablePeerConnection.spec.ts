import { MediaDirection } from '../../service/RTC/MediaDirection';
import { MediaType } from '../../service/RTC/MediaType';
import { RTCEvents } from '../../service/RTC/RTCEvents';
import browser from '../browser';
import FeatureFlags from '../flags/FeatureFlags';

import JitsiLocalTrack, { IStreamEffect } from './JitsiLocalTrack';
import RTCUtils from './RTCUtils';
import TraceablePeerConnection from './TraceablePeerConnection';

describe('TraceablePeerConnection', () => {
    // These helpers encode the sender-side direction logic used to suspend/resume a sender. The behaviour is
    // load-bearing on Firefox: unlike Chromium/WebKit, Firefox does not stop outgoing media when only the
    // encoding's active flag is set to false, so the transceiver direction has to be used instead. Without this,
    // a 2-party call routed over P2P (which suspends the JVB connection) would have a Firefox sender keep
    // transmitting over the suspended JVB connection, and the remote peer would receive the source twice - once
    // over P2P and once over JVB.
    describe('getTransceiverDirection', () => {
        // Arguments: (hasTrack, mediaType, mediaTransferActive). The two browser conditions are looked up inside
        // the helper via the browser singleton; each test stubs the specific combination it exercises.
        /**
         * Stubs the two browser checks the helper reads.
         *
         * @param {boolean} isFirefox - value returned from browser.isFirefox().
         * @param {boolean} audioActiveSupported - value returned from supportsRTCRtpEncodingParametersActiveForAudio.
         * @returns {void}
         */
        function stubBrowser(isFirefox: boolean, audioActiveSupported: boolean): void {
            spyOn(browser, 'isFirefox').and.returnValue(isFirefox);
            spyOn(browser, 'supportsRTCRtpEncodingParametersActiveForAudio').and.returnValue(audioActiveSupported);
        }

        it('suspends an audio sender that needs the audio-active workaround while audio transfer is inactive', () => {
            stubBrowser(true /* isFirefox */, false /* audioActiveSupported */);
            expect(TraceablePeerConnection.getTransceiverDirection(true, MediaType.AUDIO, false))
                .toBe(MediaDirection.INACTIVE);
        });

        it('sends from an audio sender when audio transfer is active', () => {
            stubBrowser(true, false);
            expect(TraceablePeerConnection.getTransceiverDirection(true, MediaType.AUDIO, true))
                .toBe(MediaDirection.SENDRECV);
        });

        it('does not suspend a video sender even when video transfer is inactive', () => {
            stubBrowser(true, false);
            expect(TraceablePeerConnection.getTransceiverDirection(true, MediaType.VIDEO, false))
                .toBe(MediaDirection.SENDRECV);
        });

        it('keeps an audio sender at sendrecv when the audio-active workaround is not needed', () => {
            stubBrowser(false /* isFirefox */, true /* audioActiveSupported */);
            expect(TraceablePeerConnection.getTransceiverDirection(true, MediaType.AUDIO, false))
                .toBe(MediaDirection.SENDRECV);
        });

        it('keeps a Firefox audio sender at sendrecv when the audio-active workaround is not needed', () => {
            stubBrowser(true /* isFirefox */, true /* audioActiveSupported (Firefox 154+) */);
            expect(TraceablePeerConnection.getTransceiverDirection(true, MediaType.AUDIO, false))
                .toBe(MediaDirection.SENDRECV);
        });

        it('sends from a non-Firefox sender when media transfer is active', () => {
            stubBrowser(false, true);
            expect(TraceablePeerConnection.getTransceiverDirection(true, MediaType.AUDIO, true))
                .toBe(MediaDirection.SENDRECV);
        });

        it('keeps the direction at sendrecv for Firefox when a track is removed', () => {
            stubBrowser(true /* isFirefox */, true /* audioActiveSupported */);
            expect(TraceablePeerConnection.getTransceiverDirection(false, MediaType.AUDIO, false))
                .toBe(MediaDirection.SENDRECV);
            expect(TraceablePeerConnection.getTransceiverDirection(false, MediaType.VIDEO, false))
                .toBe(MediaDirection.SENDRECV);
        });

        it('sets the direction to recvonly for non-Firefox when a track is removed', () => {
            stubBrowser(false /* isFirefox */, true /* audioActiveSupported */);
            expect(TraceablePeerConnection.getTransceiverDirection(false, MediaType.VIDEO, true))
                .toBe(MediaDirection.RECVONLY);
        });
    });

    describe('getMediaTransferDirection', () => {
        // Arguments: (enable, hasTrack). Only applied to Firefox senders.
        it('suspends a sender that has a track', () => {
            expect(TraceablePeerConnection.getMediaTransferDirection(false, true))
                .toBe(MediaDirection.INACTIVE);
        });

        it('suspends a sender even when it has no track', () => {
            expect(TraceablePeerConnection.getMediaTransferDirection(false, false))
                .toBe(MediaDirection.INACTIVE);
        });

        it('resumes a sender that has a track', () => {
            expect(TraceablePeerConnection.getMediaTransferDirection(true, true))
                .toBe(MediaDirection.SENDRECV);
        });

        it('leaves the direction unchanged when resuming a sender with no track', () => {
            // undefined => the caller must not touch the direction; replaceTrack will set it when a track is added.
            expect(TraceablePeerConnection.getMediaTransferDirection(true, false))
                .toBeUndefined();
        });
    });

    describe('_removeRemoteTrack under SSRC rewriting', () => {
        // The remote audio wedge recovery recycles a source via source-remove then source-add reusing the SAME
        // rewritten SSRC. Remote tracks are keyed by SSRC in remoteTracksBySsrc and _createRemoteTrack drops a create
        // whose SSRC is already present. So _removeRemoteTrack must clear that SSRC entry, otherwise the re-add is
        // discarded as a duplicate and the participant is left with no audio track.
        const SSRC = 12345;

        /**
         * Builds a minimal remote track stub.
         *
         * @param {string} participantId - The owner endpoint id.
         * @returns {object}
         */
        function mockRemoteTrack(participantId = 'endpoint-1'): any {
            return {
                dispose: jasmine.createSpy('dispose'),
                getParticipantId: () => participantId,
                getSsrc: () => SSRC,
                getStreamId: () => 'stream-1',
                getTrackId: () => 'track-1',
                getType: () => MediaType.AUDIO
            };
        }

        /**
         * Builds the minimal `this` context {@link TraceablePeerConnection._removeRemoteTrack} touches.
         *
         * @param {Map} remoteTracksBySsrc - The SSRC->track map.
         * @returns {object}
         */
        function context(remoteTracksBySsrc: Map<number, any>): any {
            return {
                eventEmitter: { emit: jasmine.createSpy('emit') },
                isP2P: false,
                remoteTracks: new Map(),
                remoteTracksBySsrc
            };
        }

        const removeRemoteTrack = (TraceablePeerConnection.prototype as any)._removeRemoteTrack;

        beforeEach(() => {
            spyOn(FeatureFlags, 'isSsrcRewritingSupported').and.returnValue(true);
        });

        it('clears the SSRC entry so a re-add for the same SSRC is not deduped, and emits REMOTE_TRACK_REMOVED', () => {
            const track = mockRemoteTrack();
            const ctx = context(new Map([ [ SSRC, track ] ]));

            removeRemoteTrack.call(ctx, track);

            expect(ctx.remoteTracksBySsrc.has(SSRC)).toBe(false);
            expect(track.dispose).toHaveBeenCalled();
            expect(ctx.eventEmitter.emit).toHaveBeenCalledWith(RTCEvents.REMOTE_TRACK_REMOVED, track);
        });

        it('does not clear the SSRC entry when it now maps to a different (remapped) current track', () => {
            const oldTrack = mockRemoteTrack();
            const currentTrack = mockRemoteTrack();
            const ctx = context(new Map([ [ SSRC, currentTrack ] ]));

            removeRemoteTrack.call(ctx, oldTrack);

            // The slot was remapped to currentTrack; removing the stale oldTrack must not evict currentTrack's entry.
            expect(ctx.remoteTracksBySsrc.get(SSRC)).toBe(currentTrack);
            expect(ctx.eventEmitter.emit).toHaveBeenCalledWith(RTCEvents.REMOTE_TRACK_REMOVED, oldTrack);
        });

        it('releases the SSRC of a removed track whose owner was cleared, without emitting', () => {
            const track = mockRemoteTrack('' /* no participantId */);
            const ctx = context(new Map([ [ SSRC, track ] ]));

            ctx._removeRemoteTrack = removeRemoteTrack;
            spyOn(RTCUtils, 'isUserStreamById').and.returnValue(true);

            (TraceablePeerConnection.prototype as any)._remoteTrackRemoved.call(
                ctx, { id: 'stream-1' }, { id: 'track-1' });

            expect(track.dispose).toHaveBeenCalled();
            expect(ctx.remoteTracksBySsrc.has(SSRC)).toBe(false);
            expect(ctx.eventEmitter.emit).not.toHaveBeenCalled();
        });
    });

    describe('_remoteTrackAdded source lookup', () => {
        const videoMLine = (mid: string, ssrcLines: string[]) => [
            'm=video 9 UDP/TLS/RTP/SAVPF 100\r\n',
            'c=IN IP4 0.0.0.0\r\n',
            'a=rtpmap:100 VP8/90000\r\n',
            `a=mid:${mid}\r\n`,
            'a=sendonly\r\n',
            ...ssrcLines.map(line => `${line}\r\n`)
        ].join('');

        /**
         * Builds the minimal `this` context {@link TraceablePeerConnection._remoteTrackAdded} touches.
         *
         * @param {string[]} mLines - The remote SDP's media sections.
         * @returns {object}
         */
        function context(mLines: string[]): any {
            return {
                _createRemoteTrack: jasmine.createSpy('_createRemoteTrack'),
                _remoteSsrcMap: new Map(),
                _signalingLayer: {
                    getPeerMediaInfo: () => undefined,
                    getSSRCOwner: () => 'endpoint-1',
                    getTrackSourceName: () => 'endpoint-1-v0',
                    isSyntheticSource: () => false
                },
                // The bridge connection, where mids come from the bridge and need not be in order.
                isP2P: false,
                remoteDescription: {
                    sdp: [
                        'v=0\r\n',
                        'o=- 123 2 IN IP4 127.0.0.1\r\n',
                        's=-\r\n',
                        't=0 0\r\n',
                        ...mLines
                    ].join('')
                }
            };
        }

        const remoteTrackAdded = (TraceablePeerConnection.prototype as any)._remoteTrackAdded;

        it('picks the m-line whose mid equals the transceiver mid, not one it prefixes', () => {
            const ctx = context([
                videoMLine('10', [ 'a=ssrc:1010 msid:stream-1 track-1' ]),
                videoMLine('1', [ 'a=ssrc:1001 msid:stream-1 track-1' ])
            ]);

            remoteTrackAdded.call(ctx, { id: 'stream-1' }, { kind: MediaType.VIDEO }, { mid: '1' });

            expect(ctx._createRemoteTrack).toHaveBeenCalledWith(
                'endpoint-1', 'endpoint-1-v0', jasmine.objectContaining({ ssrc: 1001 }));
        });

        it('picks the ssrc whose msid stream id equals the stream id, not one it prefixes', () => {
            const ctx = context([
                videoMLine('0', [ 'a=ssrc:1010 msid:x-video-10 track-10', 'a=ssrc:1001 msid:x-video-1 track-1' ])
            ]);

            remoteTrackAdded.call(ctx, { id: 'x-video-1' }, { kind: MediaType.VIDEO }, { mid: '0' });

            expect(ctx._createRemoteTrack).toHaveBeenCalledWith(
                'endpoint-1', 'endpoint-1-v0', jasmine.objectContaining({ ssrc: 1001 }));
        });
    });

    describe('replaceTrack', () => {
        const replaceTrack = TraceablePeerConnection.prototype.replaceTrack;

        function transceiver(mid: string, senderTrack: object): any {
            return {
                mid,
                receiver: { track: { kind: MediaType.AUDIO } },
                sender: {
                    replaceTrack: jasmine.createSpy('replaceTrack').and.returnValue(Promise.resolve()),
                    track: senderTrack
                }
            };
        }

        function localTrack(rtcId: number, track: object): any {
            return {
                getSourceName: () => `endpoint-a${rtcId}`,
                getTrack: () => track,
                getType: () => MediaType.AUDIO,
                getVideoType: () => undefined,
                isMuted: () => false,
                rtcId,
                setSsrc: jasmine.createSpy('setSsrc')
            };
        }

        function context(transceivers: object[], mids: Map<number, string>, tracks: any[] = []): any {
            const localTracks = new Map(tracks.map(t => [ t.rtcId, t ]));

            return {
                _extractPrimarySSRC: (TraceablePeerConnection.prototype as any)._extractPrimarySSRC,
                _midsWithSentTrack: new Set(),
                _sendRtcStatsEvent: jasmine.createSpy('_sendRtcStatsEvent'),
                audioTransferActive: true,
                getLocalTracks: () => Array.from(localTracks.values()),
                isP2P: false,
                localSSRCs: new Map(),
                localTrackTransceiverMids: mids,
                localTracks,
                peerconnection: { getTransceivers: () => transceivers }
            };
        }

        it('replaces the track on the sender holding the old track', async () => {
            const micTrack = {};
            const first = transceiver('0', {});
            const second = transceiver('1', micTrack);
            const newTrack = localTrack(2, {});

            // The sender match wins over a recorded mid that points elsewhere.
            await replaceTrack.call(
                context([ first, second ], new Map([ [ 1, '0' ] ])), localTrack(1, micTrack), newTrack, true);

            expect(second.sender.replaceTrack).toHaveBeenCalledWith(newTrack.getTrack());
            expect(first.sender.replaceTrack).not.toHaveBeenCalled();
        });

        it('replaces the track of a local track whose stream was stopped while a stream effect was active', async () => {
            const audioTrack = (label: string): any => {
                const track = {
                    enabled: true,
                    getConstraints: () => ({}),
                    getSettings: () => ({}),
                    kind: 'audio',
                    label,
                    readyState: 'live',
                    stop: () => {
                        track.readyState = 'ended';
                    }
                };

                return track;
            };
            const stream = (track: MediaStreamTrack): MediaStream => ({
                getAudioTracks: () => [ track ],
                getTracks: () => [ track ],
                getVideoTracks: () => []
            }) as unknown as MediaStream;
            const effectOutput = audioTrack('MediaStreamAudioDestinationNode');
            const micTrack = audioTrack('mic');
            const effect = {
                isEnabled: () => true,
                startEffect: () => stream(effectOutput),
                stopEffect: () => undefined
            } as unknown as IStreamEffect;
            const oldTrack = new JitsiLocalTrack({
                constraints: {},
                deviceId: 'mic',
                effects: [ effect ],
                mediaType: MediaType.AUDIO,
                rtcId: 1,
                stream: stream(micTrack),
                track: micTrack
            });
            const first = transceiver('0', oldTrack.getTrack());
            const newTrack = localTrack(2, {});

            // No mid is recorded, so the sender must be found by the track it holds.
            const ctx = context([ first ], new Map(), [ oldTrack ]);

            oldTrack.stopStream();
            await replaceTrack.call(ctx, oldTrack, newTrack, false);

            expect(first.sender.replaceTrack).toHaveBeenCalledWith(newTrack.getTrack());
            expect(Array.from(ctx.localTrackTransceiverMids)).toEqual([ [ 2, '0' ] ]);
            expect(Array.from(ctx.localTracks.keys())).toEqual([ 2 ]);
        });

        it('uses the transceiver of the old track when its sender holds no track', async () => {
            // E.g. after applyConstraints() removed the track from the pc and failed to get a new stream.
            const first = transceiver('0', {});
            const second = transceiver('1', null);
            const newTrack = localTrack(2, {});

            await replaceTrack.call(
                context([ first, second ], new Map([ [ 1, '1' ] ])), localTrack(1, { label: 'mic' }), newTrack, true);

            expect(second.sender.replaceTrack).toHaveBeenCalledWith(newTrack.getTrack());
            expect(first.sender.replaceTrack).not.toHaveBeenCalled();
        });

        it('uses the transceiver of the old track when the sender holds a track the old track no longer exposes', async () => {
            // The sender holds a track that no local track owns.
            const first = transceiver('0', {});
            const second = transceiver('1', { label: 'effect output' });
            const newTrack = localTrack(2, {});

            await replaceTrack.call(
                context([ first, second ], new Map([ [ 1, '1' ] ])), localTrack(1, { label: 'mic' }), newTrack, true);

            expect(second.sender.replaceTrack).toHaveBeenCalledWith(newTrack.getTrack());
            expect(first.sender.replaceTrack).not.toHaveBeenCalled();
        });

        it('moves the mid and ssrc of the old track to the new one when replacing through its recorded mid', async () => {
            const second = transceiver('1', { label: 'effect output' });
            const oldTrack = localTrack(1, { label: 'mic' });
            const newTrack = localTrack(2, {});
            const ctx = context([ transceiver('0', {}), second ], new Map([ [ 1, '1' ] ]), [ oldTrack ]);
            const ssrcInfo = { groups: [], msid: 'msid', ssrcs: [ 1111 ] };

            ctx.localSSRCs.set(1, ssrcInfo);

            await replaceTrack.call(ctx, oldTrack, newTrack, false);

            expect(second.sender.replaceTrack).toHaveBeenCalledWith(newTrack.getTrack());
            expect(Array.from(ctx.localTrackTransceiverMids)).toEqual([ [ 2, '1' ] ]);
            expect(Array.from(ctx.localTracks.keys())).toEqual([ 2 ]);
            expect(ctx.localSSRCs.get(2)).toBe(ssrcInfo);
            expect(ctx.localSSRCs.has(1)).toBeFalse();
            expect(newTrack.setSsrc).toHaveBeenCalledWith(1111);
        });

        it('rejects when the recorded mid of the old track is sending another local track', async () => {
            const otherMicTrack = { label: 'other mic' };
            const first = transceiver('0', otherMicTrack);
            const oldTrack = localTrack(1, { label: 'mic' });

            await expectAsync(replaceTrack.call(
                context([ first ], new Map([ [ 1, '0' ] ]), [ oldTrack, localTrack(3, otherMicTrack) ]),
                oldTrack, localTrack(2, {}), true))
                .toBeRejectedWithError(/no transceiver/);
            expect(first.sender.replaceTrack).not.toHaveBeenCalled();
        });

        it('rejects when the old track is on no sender and has no known transceiver', async () => {
            const first = transceiver('0', {});

            await expectAsync(replaceTrack.call(
                context([ first ], new Map()), localTrack(1, {}), localTrack(2, {}), true))
                .toBeRejectedWithError(/no transceiver/);
            expect(first.sender.replaceTrack).not.toHaveBeenCalled();
        });
    });
});
