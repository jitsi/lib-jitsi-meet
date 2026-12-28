import { getLogger } from '@jitsi/logger';
import { isEqual } from 'lodash-es';
import { $build, $iq, Strophe } from 'strophe.js';

import { JitsiConferenceEvents } from '../../JitsiConferenceEvents';
import { JitsiTrackEvents } from '../../JitsiTrackEvents';
import { CodecMimeType } from '../../service/RTC/CodecMimeType';
import { IceRestartReason } from '../../service/RTC/IceRestartReason';
import { MediaDirection } from '../../service/RTC/MediaDirection';
import { MediaType } from '../../service/RTC/MediaType';
import { RTCEvents } from '../../service/RTC/RTCEvents';
import { IPeerMediaInfo, isSyntheticSourceKind } from '../../service/RTC/SignalingLayer';
import { SSRC_GROUP_SEMANTICS } from '../../service/RTC/StandardVideoQualitySettings';
import { ISelectedCandidatePairStats } from '../../service/RTC/TransportCost';
import { VideoType } from '../../service/RTC/VideoType';
import { IMediaConnectivity } from '../../service/connectivity/MediaConnectivity';
import { AnalyticsEvents, createAudioWedgeRecoveryEvent, createJingleEvent } from '../../service/statistics/AnalyticsEvents';
import { JingleReasonCondition } from '../../service/xmpp/JingleReasonCondition';
import { XMPPEvents } from '../../service/xmpp/XMPPEvents';
import { XEP } from '../../service/xmpp/XMPPExtensioProtocols';
import { COMMIT_HASH } from '../../version';
import JitsiLocalTrack from '../RTC/JitsiLocalTrack';
import JitsiRemoteTrack from '../RTC/JitsiRemoteTrack';
import RemoteAudioWedgeDetector from '../RTC/RemoteAudioWedgeDetector';
import { SS_DEFAULT_FRAME_RATE } from '../RTC/ScreenObtainer';
import TraceablePeerConnection, { IAudioQuality, IVideoQuality } from '../RTC/TraceablePeerConnection';
import RTCStats from '../RTCStats/RTCStats';
import { RTCStatsEvents } from '../RTCStats/RTCStatsEvents';
import browser from '../browser';
import MediaConnectivityMonitor from '../connectivity/MediaConnectivityMonitor';
import FeatureFlags from '../flags/FeatureFlags';
import SDP from '../sdp/SDP';
import { SDPDiffer } from '../sdp/SDPDiffer';
import SDPUtil from '../sdp/SDPUtil';
import Statistics from '../statistics/statistics';
import AsyncQueue, { ClearedQueueError } from '../util/AsyncQueue';
import { TraceParentExtension } from '../util/OTel';
import { exists, findAll, findFirst, getAttribute, getLastChildElement } from '../util/XMLUtils';

import JingleSession from './JingleSession';
import { JingleSessionState } from './JingleSessionState';
import { MediaSessionEvents } from './MediaSessionEvents';
import { handleStropheError } from './StropheErrorHandler';
import XmppConnection from './XmppConnection';

const logger = getLogger('xmpp:JingleSessionPC');

/**
 * Constant tells how long we're going to wait for IQ response, before timeout
 * error is  triggered.
 * @type {number}
 */
const IQ_TIMEOUT: number = 10000;

/*
 * The default number of samples (per stat) to keep when webrtc stats gathering
 * is enabled in TraceablePeerConnection.
 */
const DEFAULT_MAX_STATS: number = 300;

/**
 * The time duration for which the client keeps gathering ICE candidates to be sent out in a single IQ.
 * @type {number} timeout in ms.
 */
const ICE_CAND_GATHERING_TIMEOUT: number = 150;

/**
 * How long the media stats sampler runs after an in-place ICE restart started, in ms.
 * @type {number}
 */
const ICE_RESTART_STATS_DURATION: number = 3000;

/**
 * The interval at which media stats are sampled during an ICE restart, in ms.
 * @type {number}
 */
const ICE_RESTART_STATS_INTERVAL: number = 100;

/**
 * The prefix used by all the logs of the in-place ICE restart flow, so that a whole restart can be extracted from
 * a log file with a single grep.
 * @type {string}
 */
const ICE_RESTART_LOG_PREFIX: string = '[ice-restart]';

/**
 * Matches a plain decimal string (no sign, no separators). Used as the first check on a signaled ssrc attribute.
 * @type {RegExp}
 */
const SSRC_PATTERN = /^\d+$/;

/**
 * The largest valid RTP SSRC, i.e. the unsigned 32-bit maximum (RFC 5576).
 * @type {number}
 */
const MAX_SSRC = 0xFFFFFFFF;

/**
 * Checks that a signaled ssrc attribute is a plain decimal string within the unsigned 32-bit SSRC range (RFC 5576).
 * Signaled ssrcs are validated before use since they end up in SDP text, string lookups, and {@code Number()}
 * coercion (a digit string above the 32-bit range would lose integer precision when coerced).
 *
 * @param {string} ssrc - The raw ssrc attribute value.
 * @returns {boolean} Whether the value is a valid SSRC.
 */
function isValidSsrc(ssrc: string): boolean {
    return SSRC_PATTERN.test(ssrc) && Number(ssrc) <= MAX_SSRC;
}

/**
 * Reads the endpoint ID given a string which represents either the endpoint's full JID, or the endpoint ID itself.
 * @param {String} jidOrEndpointId A string which is either the full JID of a participant, or the ID of an
 * endpoint/participant.
 * @returns The endpoint ID associated with 'jidOrEndpointId'.
 */
function getEndpointId(jidOrEndpointId: string): string {
    return Strophe.getResourceFromJid(jidOrEndpointId) || jidOrEndpointId;
}

/**
 * Add "source" element as a child of "description" element.
 * @param {Object} description The "description" element to add to.
 * @param {Object} s Contains properties of the source being added.
 * @param {Number} ssrc_ The SSRC.
 * @param {String} msid The "msid" attribute.
 */
function _addSourceElement(description: any, s: any, ssrc_: number, msid: string): void {
    const source = description.c('source', {
        name: s.source,
        ssrc: ssrc_,
        videoType: s.videoType?.toLowerCase(),
        xmlns: XEP.SOURCE_ATTRIBUTES
    });

    source.c('parameter', {
        name: 'msid',
        value: msid
    }).up();

    // The mid the bridge stamps on this source's packets (mid-based demuxing under SSRC rewriting). Used as the
    // m-line's mid so the negotiated SDP matches the stamped extension.
    if (s.mid) {
        source.c('parameter', {
            name: 'mid',
            value: s.mid
        }).up();
    }

    source.c('ssrc-info', {
        owner: s.owner,
        xmlns: 'http://jitsi.org/jitmeet'
    }).up();

    source.up();
}

/**
 * @typedef {Object} JingleSessionPCOptions
 * video test ?(ask George).
 * @property {boolean} disableRtx - Described in the config.js[1].
 * @property {boolean} disableSimulcast - Described in the config.js[1].
 * @property {boolean} enableInsertableStreams - Set to true when the insertable streams constraints is to be enabled
 * on the PeerConnection.
 * @property {boolean} failICE - it's an option used in the tests. Set to
 * <tt>true</tt> to block any real candidates and make the ICE fail.
 * @property {boolean} gatherStats - Described in the config.js[1].
 * @property {object} p2p - Peer to peer related options (FIXME those could be
 * fetched from config.p2p on the upper level).
 * @property {Object} testing - Testing and/or experimental options.
 * @property {boolean} webrtcIceUdpDisable - Described in the config.js[1].
 * @property {boolean} webrtcIceTcpDisable - Described in the config.js[1].
 *
 * [1]: https://github.com/jitsi/jitsi-meet/blob/master/config.js
 */
interface IJingleSessionPCOptions {
    audioQuality?: IAudioQuality;
    channelLastN?: number;
    codecSettings?: CodecMimeType[];
    desktopSharingFrameRate?: {
        max?: number;
    };
    disableRtx?: boolean;
    disableSimulcast?: boolean;
    enableInsertableStreams?: boolean;
    failICE?: boolean;
    forceTurnRelay?: boolean;
    gatherStats?: boolean;
    mediaConnectivity?: {
        checkingTimeout?: number;
    };
    p2p?: object;
    startSilent?: boolean;
    testing?: {
        debugIceRestart?: boolean;
        enableCodecSelectionAPI?: boolean;
        failICE?: boolean;
    };
    videoQuality?: IVideoQuality;
    webrtcIceTcpDisable?: boolean;
    webrtcIceUdpDisable?: boolean;
}

/**
 * Interface for Jingle error objects returned by the error handler.
 */
interface IJingleError {
    code?: string;
    msg?: string;
    reason?: string;
    session?: string;
}

/**
 * Interface for remote source frame height constraints.
 */
interface ISourceFrameHeight {
    maxHeight: string;
    sourceName: string;
}

/**
 * Interface for Jingle session termination options.
 */
export interface ITerminateOptions {
    reason?: JingleReasonCondition;
    reasonDescription?: string;
    requestRestart?: boolean;
    sendSessionTerminate?: boolean;
}

/**
 *
 */
export default class JingleSessionPC extends JingleSession {
    private _bridgeSessionId: Nullable<string>;
    private _cachedOldLocalSdp: Optional<SDP>;
    private _cachedNewLocalSdp: Optional<SDP>;
    private _iceCheckingStartedTimestamp: Nullable<number>;
    private _gatheringStartedTimestamp: Nullable<number>;
    private _iceRestartT0: Nullable<number>;
    private _iceRestartStatsTimer: Nullable<number>;
    private _lastIceGeneration: number;
    private _sourceReceiverConstraints: Nullable<Map<string, number>>;
    private _localSendReceiveVideoActive: boolean;
    private _remoteSendReceiveVideoActive: boolean;
    private _gatheringReported: boolean;
    private _xmppListeners: Array<() => void>;
    private _removeSenderVideoConstraintsChangeListener: Nullable<() => void>;
    private _audioWedgeDetector: Nullable<RemoteAudioWedgeDetector>;
    private _mediaConnectivityMonitor: Nullable<MediaConnectivityMonitor>;
    private _removeSelectedCandidatePairListener: Nullable<() => void>;
    private usesCodecSelectionAPI: boolean;
    private wasConnected: boolean;
    private isReconnect: boolean;
    private wasstable: boolean;
    private webrtcIceUdpDisable: boolean;
    private webrtcIceTcpDisable: boolean;
    private remoteSourceMaxFrameHeights: ISourceFrameHeight[];

    /**
     * @internal
     */
    isP2P: boolean;

    lasticecandidate: boolean;
    numRemoteVideoSources: number;
    numRemoteAudioSources: number;
    modificationQueue: AsyncQueue;
    establishmentDuration: Nullable<number>;
    options: IJingleSessionPCOptions;
    peerconnection: TraceablePeerConnection;
    failICE: boolean;

    /**
     * Parses 'senders' attribute of the video content.
     * @param {Element} jingleContents
     * @return {Nullable<string>} one of the values of content "senders" attribute
     * defined by Jingle. If there is no "senders" attribute or if the value is
     * invalid then <tt>null</tt> will be returned.
     * @private
     */
    static parseVideoSenders(jingleContents: Element): Nullable<string> {
        const videoContents = findFirst(jingleContents, ':scope>content[name="video"]');
        const senders = getAttribute(videoContents, 'senders');

        if (senders === 'both'
            || senders === 'initiator'
            || senders === 'responder'
            || senders === 'none') {
            return senders;
        }

        return null;
    }

    /**
     * Parses the source-name and max frame height value of the 'content-modify' IQ when source-name signaling
     * is enabled.
     *
     * @param {Element} jingleContents - An element pointing to the '>jingle' element.
     * @returns {Nullable<Object>}
     */
    static parseSourceMaxFrameHeight(jingleContents: Element): Nullable<ISourceFrameHeight[]> {
        const receiverConstraints: ISourceFrameHeight[] = [];
        const sourceFrameHeightSel = findAll(jingleContents, ':scope>content[name="video"]>source-frame-height');
        let maxHeight: string, sourceName: string;

        if (sourceFrameHeightSel.length) {
            sourceFrameHeightSel.forEach(source => {
                sourceName = source.getAttribute('sourceName');
                maxHeight = source.getAttribute('maxHeight');
                receiverConstraints.push({
                    maxHeight,
                    sourceName
                });
            });

            return receiverConstraints;
        }

        return null;
    }

    /* eslint-disable max-params */

    /**
     * Creates new <tt>JingleSessionPC</tt>
     * @param {string} sid the Jingle Session ID - random string which identifies the session
     * @param {string} localJid our JID
     * @param {string} remoteJid remote peer JID
     * @param {XmppConnection} connection - The XMPP connection instance.
     * @param mediaConstraints the media constraints object passed to createOffer/Answer, as defined
     * by the WebRTC standard
     * @param pcConfig The {@code RTCConfiguration} to use for the WebRTC peer connection.
     * @param {boolean} isP2P indicates whether this instance is meant to be used in a direct, peer to
     * peer connection or <tt>false</tt> if it's a JVB connection.
     * @param {boolean} isInitiator indicates if it will be the side which initiates the session.
     * @constructor
     *
     * @implements {SignalingLayer}
     */
    constructor(
            sid: string,
            localJid: string,
            remoteJid: string,
            connection: XmppConnection,
            mediaConstraints: MediaStreamConstraints,
            pcConfig: RTCConfiguration,
            isP2P: boolean,
            isInitiator: boolean) {
        super(
            sid,
            localJid,
            remoteJid, connection, mediaConstraints, pcConfig, isInitiator);

        /**
         * The bridge session's identifier. One Jingle session can during
         * it's lifetime participate in multiple bridge sessions managed by
         * Jicofo. A new bridge session is started whenever Jicofo sends
         * 'session-initiate'.
         *
         * @type {?string}
         * @private
         */
        this._bridgeSessionId = null;

        /**
         * The oldest SDP passed to {@link notifyMySSRCUpdate} while the XMPP connection was offline that will be
         * used to update Jicofo once the XMPP connection goes back online.
         * @type {Optional<SDP>}
         * @private
         */
        this._cachedOldLocalSdp = undefined;

        /**
         * The latest SDP passed to {@link notifyMySSRCUpdate} while the XMPP connection was offline that will be
         * used to update Jicofo once the XMPP connection goes back online.
         * @type {Optional<SDP>}
         * @private
         */
        this._cachedNewLocalSdp = undefined;

        /**
         * Stores result of {@link window.performance.now()} at the time when
         * ICE enters 'checking' state.
         * @type {Nullable<number>}
         * @private
         */
        this._iceCheckingStartedTimestamp = null;

        /**
         * Stores result of {@link window.performance.now()} at the time when
         * first ICE candidate is spawned by the peerconnection to mark when
         * ICE gathering started. That's, because ICE gathering state changed
         * events are not supported by most of the browsers, so we try something
         * that will work everywhere. It may not be as accurate, but given that
         * 'host' candidate usually comes first, the delay should be minimal.
         * @type {Nullable<number>} null if no value has been stored yet
         * @private
         */
        this._gatheringStartedTimestamp = null;

        /**
         * Stores the result of {@link window.performance.now()} at the time when an in-place ICE restart started.
         * Used as the reference point ("t+Xms") for the ICE restart instrumentation logs. Reset to null when the
         * ICE restart stats sampler finishes.
         * @type {Nullable<number>}
         * @private
         */
        this._iceRestartT0 = null;

        /**
         * The id of the interval timer of the ICE restart stats sampler, if it is currently running.
         * @type {Nullable<number>}
         * @private
         */
        this._iceRestartStatsTimer = null;

        /**
         * The highest ICE generation of a bridge transport that was applied to this session, as carried by the
         * `ice-generation` attribute of the `<transport>` of an in-place ICE restart 'transport-info'. Zero means
         * no in-place ICE restart has been applied yet (the initial transport carries no generation). Used as a
         * monotonic guard against duplicate or reordered pushes, see {@link onBridgeIceRestartTransport}.
         * @type {number}
         * @private
         */
        this._lastIceGeneration = 0;

        /**
         * Receiver constraints (max height) set by the application per remote source. Will be used for p2p connection.
         *
         * @type {Map<string, number>}
         */
        this._sourceReceiverConstraints = undefined;

        /**
         * Indicates whether or not this session is willing to send/receive
         * video media. When set to <tt>false</tt> the underlying peer
         * connection will disable local video transfer and the remote peer will
         * be will be asked to stop sending video via 'content-modify' IQ
         * (the senders attribute of video contents will be adjusted
         * accordingly). Note that this notification is sent only in P2P
         * session, because Jicofo does not support it yet. Obviously when
         * the value is changed from <tt>false</tt> to <tt>true</tt> another
         * notification will be sent to resume video transfer on the remote
         * side.
         * @type {boolean}
         * @private
         */
        this._localSendReceiveVideoActive = true;

        /**
         * Indicates whether or not the remote peer has video transfer active.
         * When set to <tt>true</tt> it means that remote peer is neither
         * sending nor willing to receive video. In such case we'll ask
         * our peerconnection to stop sending video by calling
         * {@link TraceablePeerConnection.setVideoTransferActive} with
         * <tt>false</tt>.
         * @type {boolean}
         * @private
         */
        this._remoteSendReceiveVideoActive = true;

        /**
         * Marks that ICE gathering duration has been reported already. That
         * prevents reporting it again.
         * @type {boolean}
         * @private
         */
        this._gatheringReported = false;

        this.lasticecandidate = false;

        /**
         * Indicates whether or not this <tt>JingleSessionPC</tt> is used in
         * a peer to peer type of session.
         * @type {boolean} <tt>true</tt> if it's a peer to peer
         * session or <tt>false</tt> if it's a JVB session
         */
        this.isP2P = isP2P;

        /**
         * Number of remote video sources, in SSRC rewriting mode.
         * Used to generate next unique msid attribute.
         *
         * @type {Number}
         */
        this.numRemoteVideoSources = 0;

        /**
         * Number of remote audio sources, in SSRC rewriting mode.
         * Used to generate next unique msid attribute.
         *
         * @type {Number}
         */
        this.numRemoteAudioSources = 0;

        /**
         * Remote preference for the receive video max frame heights when source-name signaling is enabled.
         *
         * @type {Optional<Map<string, number>>}
         * @private
         */
        this.remoteSourceMaxFrameHeights = undefined;

        /**
         * The queue used to serialize operations done on the peerconnection after the session is established.
         * The queue is paused until the first offer/answer cycle is complete. Only track or codec related
         * operations which necessitate a renegotiation cycle need to be pushed to the modification queue.
         * These tasks will be executed after the session has been established.
         *
         * @type {AsyncQueue}
         */
        this.modificationQueue = new AsyncQueue();
        this.modificationQueue.pause();

        /**
         * Flag used to guarantee that the connection established event is
         * triggered just once.
         * @type {boolean}
         */
        this.wasConnected = false;

        /**
         * Keeps track of how long (in ms) it took from ICE start to ICE
         * connect.
         *
         * @type {number}
         */
        this.establishmentDuration = undefined;

        this._audioWedgeDetector = null;
        this._mediaConnectivityMonitor = null;
        this._removeSelectedCandidatePairListener = null;

        this._xmppListeners = [];
        this._xmppListeners.push(
            connection.addCancellableListener(
                XmppConnection.Events.CONN_STATUS_CHANGED,
                this.onXmppStatusChanged.bind(this))
        );

        this._removeSenderVideoConstraintsChangeListener = undefined;
    }

    /**
     * Handles either Jingle 'source-add' or 'source-remove' message for this Jingle session.
     *
     * @param {boolean} isAdd <tt>true</tt> for 'source-add' or <tt>false</tt> otherwise.
     * @param {Array<Element>} elem an array of Jingle "content" elements.
     * @returns {Promise} resolved when the operation is done or rejected with an error.
     */
    private _addOrRemoveRemoteStream(isAdd: boolean, elem: Element[]): void {
        const logPrefix = isAdd ? 'addRemoteStream' : 'removeRemoteStream';
        const workFunction = (finishedCallback: (error) => void) => {
            if (!this.peerconnection.remoteDescription?.sdp) {
                const errMsg = `${logPrefix} - received before remoteDescription is set, ignoring!!`;

                logger.error(errMsg);
                finishedCallback(errMsg);

                return;
            }

            logger.debug(`${this} Processing ${logPrefix}`);

            const currentRemoteSdp = new SDP(this.peerconnection.remoteDescription.sdp, this.isP2P);
            const sourceDescription = this._processSourceMapFromJingle(elem, isAdd);

            if (!sourceDescription.size) {
                logger.debug(`${this} ${logPrefix} - no sources to ${isAdd ? 'add' : 'remove'}`);
                finishedCallback(undefined);
            }

            logger.debug(`${isAdd ? 'adding' : 'removing'} sources=${Array.from(sourceDescription.keys())}`);

            // Update the remote description.
            const modifiedMids = currentRemoteSdp.updateRemoteSources(sourceDescription, isAdd);

            for (const mid of modifiedMids) {
                if (this.isP2P) {
                    const { media } = SDPUtil.parseMLine(currentRemoteSdp.media[mid].split('\r\n')[0]);
                    const desiredDirection = this.peerconnection.getDesiredMediaDirection(media as MediaType, isAdd);
                    const currentDirections = isAdd ? [ MediaDirection.RECVONLY, MediaDirection.INACTIVE ]
                        : [ MediaDirection.SENDRECV, MediaDirection.SENDONLY ];

                    currentDirections.forEach(direction => {
                        currentRemoteSdp.media[mid] = currentRemoteSdp.media[mid]
                            .replace(`a=${direction}`, `a=${desiredDirection}`);
                    });
                    currentRemoteSdp.raw = currentRemoteSdp.session + currentRemoteSdp.media.join('');
                }
            }

            this._renegotiate(currentRemoteSdp.raw).then(() => {
                logger.debug(`${this} ${logPrefix} - OK`);
                finishedCallback(undefined);
            }, error => {
                logger.error(`${this} ${logPrefix} failed:`, error);
                finishedCallback(error);
            });
        };

        logger.debug(`${this} Queued ${logPrefix} task`);

        // Queue and execute
        this.modificationQueue.push(workFunction);
    }

    /**
     * See {@link addTrackToPc} and {@link removeTrackFromPc}.
     *
     * @param {boolean} isRemove <tt>true</tt> for "remove" operation or <tt>false</tt> for "add" operation.
     * @param {JitsiLocalTrack} track the track that will be added/removed.
     * @returns {Promise} resolved when the operation is done or rejected with an error.
     */
    private _addRemoveTrack(isRemove: boolean, track: JitsiLocalTrack): Promise<void> {
        if (!track) {
            return Promise.reject('invalid "track" argument value');
        }
        const operationName = isRemove ? 'removeTrack' : 'addTrack';
        const workFunction = finishedCallback => {
            const tpc = this.peerconnection;

            if (!tpc) {
                finishedCallback(`Error:  tried ${operationName} track with no active peer connection`);

                return;
            }
            const operationPromise
                = isRemove
                    ? tpc.removeTrackFromPc(track)
                    : tpc.addTrackToPc(track);

            operationPromise
                .then(shouldRenegotiate => {
                    if (shouldRenegotiate) {
                        this._renegotiate().then(finishedCallback);
                    } else {
                        finishedCallback();
                    }
                },
                finishedCallback /* will be called with an error */);
        };

        logger.debug(`${this} Queued ${operationName} task`);

        return new Promise((resolve, reject) => {
            this.modificationQueue.push(
                workFunction,
                error => {
                    if (error) {
                        if (error instanceof ClearedQueueError) {
                            // The session might have been terminated before the task was executed, making it obsolete.
                            logger.debug(`${this} ${operationName} aborted: session terminated`);
                            resolve();

                            return;
                        }
                        logger.error(`${this} ${operationName} failed`);
                        reject(error);
                    } else {
                        logger.debug(`${this} ${operationName} done`);
                        resolve();
                    }
                });
        });
    }

    /**
     * Checks whether or not this session instance is still operational.
     *
     * @returns {boolean} {@code true} if operation or {@code false} otherwise.
     */
    private _assertNotEnded(): boolean {
        return this.state !== JingleSessionState.ENDED;
    }

    /**
     * Starts the remote audio wedge watchdog for this session if applicable. The watchdog only runs against a JVB
     * connection that uses SSRC rewriting, since that is the only configuration affected by the Chrome/WebRTC
     * audio-demux wedge. It is started once the connection is established and is a no-op on subsequent ICE
     * (re)connections.
     *
     * @returns {void}
     */
    private _maybeStartAudioWedgeDetector(): void {
        if (this._audioWedgeDetector
                || this.isP2P
                || !FeatureFlags.isSsrcRewritingSupported()
                || this.options.startSilent) {
            return;
        }

        this._audioWedgeDetector = new RemoteAudioWedgeDetector(this.peerconnection, {
            onWedgeDetected: track => this._recoverWedgedAudioSource(track)
        });
        this._audioWedgeDetector.start();
    }

    /**
     * Takes in a jingle offer iq, returns the new sdp offer that can be set as remote description in the
     * peerconnection.
     *
     * @param {Element} offerIq the incoming offer.
     * @returns {SDP object} the jingle offer translated to SDP.
     */
    private _processNewJingleOfferIq(offerIq: Element): SDP {
        const remoteSdp = new SDP('', this.isP2P);

        if (this.webrtcIceTcpDisable) {
            remoteSdp.removeTcpCandidates = true;
        }
        if (this.webrtcIceUdpDisable) {
            remoteSdp.removeUdpCandidates = true;
        }
        if (this.failICE) {
            remoteSdp.failICE = true;
        }

        remoteSdp.fromJingle(offerIq);
        this._processSourceMapFromJingle(findAll(offerIq, ':scope>content'));

        return remoteSdp;
    }

    /**
     * Parses the SSRC information from the source-add/source-remove element passed and updates the SSRC owners.
     *
     * @param {Object} sourceElement the source-add/source-remove element from jingle.
     * @param {boolean} isAdd true if the sources are being added, false if they are to be removed.
     * @returns {Map<string, Object>} - The map of source name to ssrcs, msid and groups.
     */
    private _processSourceMapFromJingle(sourceElement: object, isAdd: boolean = true): Map<string, object> {
        /**
         * Map of source name to ssrcs, mediaType, msid and groups.
         * @type {Map<string,
         *  {
         *      mediaType: string,
         *      msid: string,
         *      ssrcList: Array<number>,
         *      groups: ISsrcGroupInfo
         *  }>}
         */
        const sourceDescription = new Map();
        const sourceElementArray = Array.isArray(sourceElement) ? sourceElement : [ sourceElement ];

        for (const content of sourceElementArray) {
            const descriptionsWithSources
                = findAll(content, ':scope>description').filter((el: Element) => exists(el, ':scope>source'));

            for (const description of descriptionsWithSources) {
                const mediaType = getAttribute(description, 'media');

                if (mediaType === MediaType.AUDIO && this.options.startSilent) {

                    // eslint-disable-next-line no-continue
                    continue;
                }

                // Get direct source children, excluding those inside ssrc-group elements
                const sources = findAll(description, ':scope>source');
                const removeSsrcs = [];

                for (const source of sources) {
                    const ssrc = getAttribute(source, 'ssrc');

                    if (!isValidSsrc(ssrc)) {
                        logger.warn(`${this} Ignoring source with invalid ssrc=${ssrc}`);

                        // eslint-disable-next-line no-continue
                        continue;
                    }

                    const sourceName = getAttribute(source, 'name');
                    const msid = getAttribute(findFirst(source, ':scope>parameter[name="msid"]'), 'value');
                    const mid = getAttribute(findFirst(source, ':scope>parameter[name="mid"]'), 'value');
                    let videoType = getAttribute(source, 'videoType');

                    // If the videoType is DESKTOP_HIGH_FPS for remote tracks, we should treat it as DESKTOP.
                    if (videoType === VideoType.DESKTOP_HIGH_FPS) {
                        videoType = VideoType.DESKTOP;
                    }

                    if (sourceDescription.has(sourceName)) {
                        sourceDescription.get(sourceName).ssrcList?.push(ssrc);
                    } else {
                        sourceDescription.set(sourceName, {
                            groups: [],
                            mediaType,
                            mid,
                            msid,
                            ssrcList: [ ssrc ],
                            videoType
                        });
                    }

                    // Update the source owner and source name.
                    // Use *|xmlns to match xmlns attributes across any namespace (CSS Selectors Level 3)
                    const owner = getAttribute(
                        findFirst(source, ':scope>ssrc-info[*|xmlns="http://jitsi.org/jitmeet"]'), 'owner');

                    if (owner && isAdd) {
                        // JVB source-add.
                        this._signalingLayer.setSSRCOwner(Number(ssrc), getEndpointId(owner), sourceName);
                    } else if (isAdd) {
                        // P2P source-add.
                        this._signalingLayer.setSSRCOwner(Number(ssrc),
                            Strophe.getResourceFromJid(this.remoteJid), sourceName);
                    } else {
                        removeSsrcs.push(Number(ssrc));
                    }
                }

                // 'source-remove' from remote peer.
                removeSsrcs.length && this._signalingLayer.removeSSRCOwners(removeSsrcs);

                findAll(description, ':scope>ssrc-group').forEach(group => {
                    const semantics = getAttribute(group, 'semantics');

                    if (!Object.values(SSRC_GROUP_SEMANTICS).includes(semantics as SSRC_GROUP_SEMANTICS)) {
                        logger.warn(`${this} Ignoring ssrc-group with unknown semantics=${semantics}`);

                        return;
                    }

                    const groupSsrcs = [];

                    findAll(group, ':scope>source').forEach(source => {
                        groupSsrcs.push(getAttribute(source, 'ssrc'));
                    });

                    // A group's member ssrcs are only used if the group's ssrc set matches a source's (already
                    // validated) ssrcList below, so a group referencing an invalid ssrc can never be attached and
                    // does not need a separate numeric check here.
                    for (const [ sourceName, { ssrcList } ] of sourceDescription) {
                        if (isEqual(ssrcList.slice().sort(), groupSsrcs.slice().sort())) {
                            sourceDescription.get(sourceName).groups.push({
                                semantics,
                                ssrcs: groupSsrcs
                            });
                        }
                    }
                });
            }
        }

        sourceDescription.size && this.peerconnection.updateRemoteSources(sourceDescription, isAdd);

        return sourceDescription;
    }

    /**
     * Recovers a remote audio source that the {@link RemoteAudioWedgeDetector} has flagged as wedged (mapped and
     * unmuted, but receiving no inbound RTP). The recovery recycles just that source by synthesizing a source-remove
     * followed by a source-add, reusing the same machinery as {@link processSourceMap}. The source-remove rejects the
     * source's m-line (forcing Chrome to delete the stuck receive stream) and the source-add re-signals the same SSRC
     * on a fresh m-line, which binds cleanly. Both operations are scoped to the single affected source.
     *
     * The recovery is gated by a guard that runs on the modification queue: the bridge can remap the slot (the same
     * rewritten SSRC) to a different source, or remove it entirely, between detection and execution. The guard
     * re-resolves the track by SSRC at execution time and skips the recovery if the SSRC is no longer mapped to the
     * source that was detected as wedged - letting the normal sources-map flow own the slot and the watchdog re-detect
     * on a later cycle. This prevents recycling a source with stale owner/source-name metadata.
     *
     * A source that the bridge demuxes by mid is not recycled. The source-add would give the fresh m-line a new mid,
     * while the bridge keeps the slot's mid on the forwarded packets, and the rejected m-line still holds that mid in
     * the SDP. Mid demux removes the cause of the wedge, so a detection there is a source that receives nothing because
     * nothing is sent to it.
     *
     * @param {JitsiRemoteTrack} track - The wedged remote audio track.
     * @returns {void}
     */
    private _recoverWedgedAudioSource(track: JitsiRemoteTrack): void {
        const ssrc = track.getSsrc();
        const detectedSource = track.getSourceName();

        if (typeof ssrc !== 'number' || !detectedSource) {
            logger.warn(`${this} Cannot recover wedged audio source, missing ssrc/source-name`);

            return;
        }

        const workFunction = (finishedCallback: (error?) => void) => {
            // The slot may have been remapped or removed between detection and now. getTrackBySSRC always resolves to a
            // remote track for a rewritten remote SSRC.
            const currentTrack = this.peerconnection?.getTrackBySSRC(ssrc) as Nullable<JitsiRemoteTrack>;

            if (!currentTrack || currentTrack.getSourceName() !== detectedSource) {
                logger.warn(`${this} Skipping wedge recovery for audio source ${detectedSource} (ssrc=${ssrc}): the `
                    + `slot was remapped or removed (now=${currentTrack?.getSourceName() ?? 'gone'}). The watchdog `
                    + 'will re-detect if it is still wedged.');
                finishedCallback();

                return;
            }

            const source = currentTrack.getSourceName();
            const owner = currentTrack.getParticipantId();

            // A recycled source gets a new m-line with a new mid, but the bridge keeps the slot's mid on the packets.
            // The recycle would move the slot to an m-line that those packets do not match.
            if (this.peerconnection.getRemoteSourceInfoBySourceName(source)?.mid) {
                logger.warn(`${this} Skipping wedge recovery for audio source ${source} (ssrc=${ssrc}): the slot is `
                    + 'demuxed by mid, and recycling it would change the mid of its m-line.');
                finishedCallback();

                return;
            }

            logger.warn(`${this} Recycling wedged remote audio source ${source} (ssrc=${ssrc}, owner=${owner})`);

            // Builds a single-source Jingle "content" element for the wedged source, identical in shape to the ones
            // produced by processSourceMap for an audio source-add.
            const buildSourceNode = () => {
                const src = { owner, source };
                const msid = `remote-audio-${++this.numRemoteAudioSources}`;
                const node = $build('content', {
                    name: MediaType.AUDIO,
                    xmlns: 'urn:xmpp:jingle:1'
                }).c('description', {
                    media: MediaType.AUDIO,
                    xmlns: XEP.RTP_MEDIA
                });

                _addSourceElement(node, src, ssrc, `${msid} ${msid}`);

                return node.up().node;
            };

            this._addOrRemoveRemoteStream(false /* remove */, buildSourceNode());
            this._addOrRemoveRemoteStream(true /* add */, buildSourceNode());

            Statistics.sendAnalytics(createAudioWedgeRecoveryEvent({
                owner,
                'source_name': source,
                ssrc
            }));

            finishedCallback();
        };

        logger.debug(`${this} Queued wedge recovery task for audio source ${detectedSource} (ssrc=${ssrc})`);
        this.modificationQueue.push(workFunction);
    }

    /**
     * Does a new offer/answer flow using the existing remote description (if not provided) and signals any new sources
     * to Jicofo or the remote peer.
     *
     * @param {string} [optionalRemoteSdp] optional, raw remote sdp to use.  If not provided, the remote sdp from the
     * peerconnection will be used.
     * @returns {Promise} promise which resolves when the o/a flow is complete with no arguments or rejects with an
     * error {string}
     */
    private async _renegotiate(optionalRemoteSdp?: string): Promise<void> {
        if (this.peerconnection.signalingState === 'closed') {
            throw new Error('Attempted to renegotiate in state closed');
        }

        const remoteSdp = optionalRemoteSdp || this.peerconnection.remoteDescription.sdp;

        if (!remoteSdp) {
            throw new Error(`Cannot renegotiate without remote description, state=${this.state}`);
        }

        const remoteDescription = {
            sdp: remoteSdp,
            type: 'offer'
        } as RTCSessionDescription;

        const oldLocalSDP = this.peerconnection.localDescription.sdp;

        logger.debug(`${this} Renegotiate: setting remote description`);

        try {
            await this.peerconnection.setRemoteDescription(remoteDescription);
            logger.debug(`${this} Renegotiate: creating answer`);
            const answer = await this.peerconnection.createAnswer(this.mediaConstraints as RTCOfferOptions);

            logger.debug(`${this} Renegotiate: setting local description`);
            await this.peerconnection.setLocalDescription(answer);
            if (oldLocalSDP) {
                // Send the source updates after every renegotiation cycle.
                this.notifyMySSRCUpdate(new SDP(oldLocalSDP), new SDP(this.peerconnection.localDescription.sdp));
            }
        } catch (error) {
            logger.error(`${this} Renegotiate failed:`, error);
            throw error;
        }
    }

    /**
     * Sends 'content-modify' IQ in order to ask the remote peer to either stop or resume sending video media or to
     * adjust sender's video constraints.
     *
     * @returns {void}
     */
    private _sendContentModify() {
        const senders = this._localSendReceiveVideoActive ? 'both' : 'none';
        const sessionModify
            = $iq({
                to: this.remoteJid,
                type: 'set'
            })
                .c('jingle', {
                    action: 'content-modify',
                    initiator: this.initiatorJid,
                    sid: this.sid,
                    xmlns: 'urn:xmpp:jingle:1'
                })
                .c('content', {
                    name: MediaType.VIDEO,
                    senders
                });

        if (typeof this._sourceReceiverConstraints !== 'undefined') {
            this._sourceReceiverConstraints.forEach((maxHeight, sourceName) => {
                sessionModify
                    .c('source-frame-height', { xmlns: 'http://jitsi.org/jitmeet/video' })
                    .attrs({
                        maxHeight,
                        sourceName
                    });

                sessionModify.up();
                logger.info(`${this} sending content-modify for source-name: ${sourceName}, maxHeight: ${maxHeight}`);
            });
        }

        logger.debug(sessionModify.tree());

        this.connection.sendIQ(
            sessionModify,
            null,
            this.newJingleErrorHandler(),
            IQ_TIMEOUT);
    }

    /**
     * Sends given candidate in Jingle 'transport-info' message.
     *
     * @param {RTCIceCandidate} candidate the WebRTC ICE candidate instance
     * @returns {void}
     */
    private _sendIceCandidate(candidate: RTCIceCandidate): void {
        const localSDP = new SDP(this.peerconnection.localDescription.sdp);

        if (candidate?.candidate.length && !this.lasticecandidate) {
            const ice = SDPUtil.iceparams(localSDP.media[candidate.sdpMLineIndex], localSDP.session);
            const jcand = SDPUtil.candidateToJingle(candidate.candidate);

            if (!(ice && jcand)) {
                logger.error('failed to get ice && jcand');

                return;
            }
            ice.xmlns = XEP.ICE_UDP_TRANSPORT;

            if (this.usedrip) {
                if (this.dripContainer.length === 0) {
                    setTimeout(() => {
                        if (this.dripContainer.length === 0) {
                            return;
                        }
                        this._sendIceCandidates(this.dripContainer);
                        this.dripContainer = [];
                    }, ICE_CAND_GATHERING_TIMEOUT);
                }
                this.dripContainer.push(candidate);
            } else {
                this._sendIceCandidates([ candidate ]);
            }
        } else {
            logger.debug(`${this} _sendIceCandidate: last candidate`);

            // FIXME: remember to re-think in ICE-restart
            this.lasticecandidate = true;
        }
    }

    /**
     * Sends given candidates in Jingle 'transport-info' message.
     *
     * @param {Array<RTCIceCandidate>} candidates an array of the WebRTC ICE candidate instances.
     * @returns {void}
     */
    private _sendIceCandidates(candidates: RTCIceCandidate[]): void {
        if (!this._assertNotEnded()) {

            return;
        }

        const cand = $iq({ to: this.remoteJid,
            type: 'set' })
            .c('jingle', { action: 'transport-info',
                initiator: this.initiatorJid,
                sid: this.sid,
                xmlns: 'urn:xmpp:jingle:1' });

        const localSDP = new SDP(this.peerconnection.localDescription.sdp);

        for (let mid = 0; mid < localSDP.media.length; mid++) {
            const cands = candidates.filter(el => el.sdpMLineIndex === mid);
            const mline
                = SDPUtil.parseMLine(localSDP.media[mid].split('\r\n')[0]);

            if (cands.length > 0) {
                const ice
                    = SDPUtil.iceparams(localSDP.media[mid], localSDP.session);

                ice.xmlns = XEP.ICE_UDP_TRANSPORT;
                cand.c('content', {
                    creator: this.initiatorJid === this.localJid
                        ? 'initiator' : 'responder',
                    name: cands[0].sdpMid ? cands[0].sdpMid : mline.media
                }).c('transport', ice);
                for (let i = 0; i < cands.length; i++) {
                    const candidate
                        = SDPUtil.candidateToJingle(cands[i].candidate);

                    // Mangle ICE candidate if 'failICE' test option is enabled

                    if (this.failICE) {
                        candidate.ip = '1.1.1.1';
                    }
                    cand.c('candidate', candidate).up();
                }

                // add fingerprint
                const fingerprintLine
                    = SDPUtil.findLine(
                        localSDP.media[mid],
                        'a=fingerprint:', localSDP.session);

                if (fingerprintLine) {
                    const tmp = SDPUtil.parseFingerprint(fingerprintLine);

                    tmp.required = true;
                    cand.c(
                        'fingerprint',
                        { xmlns: 'urn:xmpp:jingle:apps:dtls:0' })
                        .t(tmp.fingerprint);
                    delete tmp.fingerprint;
                    cand.attrs(tmp);
                    cand.up();
                }
                cand.up(); // transport
                cand.up(); // content
            }
        }

        // might merge last-candidate notification into this, but it is called
        // a lot later. See webrtc issue #2340
        // logger.debug('was this the last candidate', this.lasticecandidate);
        this.connection.sendIQ(
            cand, null, this.newJingleErrorHandler(), IQ_TIMEOUT);
    }

    /**
     * Starts a short-lived sampler which logs, every {@link ICE_RESTART_STATS_INTERVAL} ms for up to
     * {@link ICE_RESTART_STATS_DURATION} ms after an ICE restart started, the number of audio/video bytes sent and
     * received since the previous sample, video freeze/PLI/dropped-frame counters (to pin down whether a visible
     * freeze is caused by receive-side packet loss around the pair cutover, as opposed to the send-side ICE
     * mechanics), the currently selected ICE candidate pair (id and state) and the total number of STUN
     * connectivity checks sent and responses received. This shows precisely when media stopped and resumed in each
     * direction during the restart, and when connectivity checks for the new ICE generation started.
     *
     * This is diagnostic-only and is off unless the `testing.debugIceRestart` config option is set.
     *
     * @private
     * @returns {void}
     */
    private _startIceRestartStatsSampler(): void {
        if (!this.options?.testing?.debugIceRestart) {
            return;
        }

        if (this._iceRestartStatsTimer !== null) {
            window.clearInterval(this._iceRestartStatsTimer);
            this._iceRestartStatsTimer = null;
        }

        const t0 = this._iceRestartT0 ?? window.performance.now();
        let prev: Nullable<{
            audioIn: number;
            audioOut: number;
            reqSent: number;
            respRecv: number;
            videoFramesDropped: number;
            videoFreezeCount: number;
            videoFreezeDurationMs: number;
            videoIn: number;
            videoOut: number;
            videoPliCount: number;
        }> = null;

        const stop = () => {
            if (this._iceRestartStatsTimer !== null) {
                window.clearInterval(this._iceRestartStatsTimer);
                this._iceRestartStatsTimer = null;
            }
            this._iceRestartT0 = null;
        };

        const sample = () => {
            const now = window.performance.now();

            if (now - t0 > ICE_RESTART_STATS_DURATION
                    || this.state === JingleSessionState.ENDED
                    || this.peerconnection?.signalingState === 'closed') {
                logger.info(`${this} ${ICE_RESTART_LOG_PREFIX} t+${Math.round(now - t0)}ms: stats sampler done`);
                stop();

                return;
            }

            this.peerconnection.getStats().then(report => {
                const cur = {
                    audioIn: 0,
                    audioOut: 0,
                    reqSent: 0,
                    respRecv: 0,
                    videoFramesDropped: 0,
                    videoFreezeCount: 0,
                    videoFreezeDurationMs: 0,
                    videoIn: 0,
                    videoOut: 0,
                    videoPliCount: 0
                };
                const pairsById = new Map<string, any>();
                let selectedPairId: Nullable<string> = null;

                report.forEach(stat => {
                    switch (stat.type) {
                    case 'outbound-rtp':
                        cur[stat.kind === MediaType.AUDIO ? 'audioOut' : 'videoOut'] += stat.bytesSent ?? 0;
                        break;
                    case 'inbound-rtp':
                        cur[stat.kind === MediaType.AUDIO ? 'audioIn' : 'videoIn'] += stat.bytesReceived ?? 0;
                        if (stat.kind === MediaType.VIDEO) {
                            cur.videoFramesDropped += stat.framesDropped ?? 0;
                            cur.videoFreezeCount += stat.freezeCount ?? 0;
                            cur.videoFreezeDurationMs += (stat.totalFreezesDuration ?? 0) * 1000;
                            cur.videoPliCount += stat.pliCount ?? 0;
                        }
                        break;
                    case 'candidate-pair':
                        pairsById.set(stat.id, stat);
                        cur.reqSent += stat.requestsSent ?? 0;
                        cur.respRecv += stat.responsesReceived ?? 0;
                        break;
                    case 'transport':
                        selectedPairId = stat.selectedCandidatePairId ?? selectedPairId;
                        break;
                    }
                });

                const pair = selectedPairId ? pairsById.get(selectedPairId) : undefined;
                const pairStr = pair ? `${selectedPairId}/${pair.state}${pair.nominated ? '(nom)' : ''}` : 'none';
                const d = (key: keyof typeof cur) => (prev === null ? cur[key] : cur[key] - prev[key]);

                logger.info(`${this} ${ICE_RESTART_LOG_PREFIX} t+${Math.round(now - t0)}ms: `
                    + `video out +${d('videoOut')}B in +${d('videoIn')}B `
                    + `audio out +${d('audioOut')}B in +${d('audioIn')}B `
                    + `video freezes +${d('videoFreezeCount')} (+${Math.round(d('videoFreezeDurationMs'))}ms) `
                    + `pli +${d('videoPliCount')} framesDropped +${d('videoFramesDropped')} `
                    + `pair=${pairStr} pairs=${pairsById.size} checks sent +${d('reqSent')} resp +${d('respRecv')}`
                    + `${prev === null ? ' (baseline, absolute values)' : ''}`);
                prev = cur;
            })
            .catch(error => {
                logger.warn(`${this} ${ICE_RESTART_LOG_PREFIX} stats sampler failed: ${error}`);
                stop();
            });
        };

        // Sample periodically, and take an immediate baseline sample.
        this._iceRestartStatsTimer = window.setInterval(sample, ICE_RESTART_STATS_INTERVAL);
        sample();
    }

    /**
     * Parses the `<candidate>` elements of a Jingle transport into {@link RTCIceCandidate} instances.
     *
     * @param {Element[]} candidateElements - the `<candidate>` elements.
     * @returns {RTCIceCandidate[]}
     * @private
     */
    private _parseIceCandidates(candidateElements: Element[]): RTCIceCandidate[] {
        return candidateElements.map(candidate => {
            let line = SDPUtil.candidateFromJingle(candidate);

            line = line.replace('\r\n', '').replace('a=', '');

            // FIXME this code does not care to handle
            // non-bundle transport
            return new RTCIceCandidate({
                candidate: line,
                sdpMLineIndex: 0,

                // FF comes up with more complex names like audio-23423,
                // Given that it works on both Chrome and FF without
                // providing it, let's leave it like this for the time
                // being...
                // sdpMid: 'audio',
                sdpMid: ''
            });
        });
    }

    /**
     * Adds the given ICE candidates to the peer connection. The caller is responsible for the serialization with
     * the rest of the peer connection operations (i.e. this is meant to be called from within a modification
     * queue task).
     *
     * @param {RTCIceCandidate[]} iceCandidates - the candidates to add.
     * @returns {Promise<void>} - resolves once all of the candidates have been added (or have failed to be added,
     * which is only logged).
     * @private
     */
    private _addIceCandidatesToPeerConnection(iceCandidates: RTCIceCandidate[]): Promise<void> {
        return Promise.all(iceCandidates.map(iceCandidate => this.peerconnection.addIceCandidate(iceCandidate)
            .then(
                () => logger.debug(`${this} addIceCandidate ok!`),
                err => logger.error(`${this} addIceCandidate failed!`, err))))
            .then(() => undefined);
    }

    /**
     * Sends a Jingle 'transport-info' carrying the local transport (the ICE credentials that the browser rotated
     * to while answering the bridge's ICE restart offer), tagged with the `ice-generation` of that restart round.
     * Jicofo's regular 'transport-info' handling relays it to the bridge, which needs it because it is the
     * controlling agent: its outgoing connectivity checks have to be authenticated with our new credentials.
     *
     * @param {SDP} localSDP - the local session description with the new local transport.
     * @param {number} generation - the ICE generation of the restart round these credentials belong to.
     * @returns {void}
     */
    private _sendIceRestartTransportInfo(localSDP: SDP, generation: number): void {
        const transportInfo = $iq({ to: this.remoteJid, type: 'set' })
            .c('jingle', {
                action: 'transport-info',
                initiator: this.initiatorJid,
                sid: this.sid,
                xmlns: 'urn:xmpp:jingle:1'
            });

        localSDP.media.forEach((medialines, idx) => {
            const mline = SDPUtil.parseMLine(medialines.split('\r\n')[0]);

            transportInfo.c('content', {
                creator: this.initiatorJid === this.localJid ? 'initiator' : 'responder',
                name: mline.media
            });
            localSDP.transportToJingle(idx, transportInfo);

            // transportToJingle() leaves the cursor back on <content>, so tag the <transport> it just appended
            // directly rather than through the builder. Not via lastElementChild: the xmldom DOM used on React
            // Native does not implement it.
            const transportEl = getLastChildElement(transportInfo.node, 'transport');

            if (transportEl) {
                transportEl.setAttribute('ice-generation', String(generation));
            } else {
                logger.warn(`${this} ${ICE_RESTART_LOG_PREFIX} gen=${generation}: could not tag the transport `
                    + 'with the ICE generation');
            }

            transportInfo.up();
        });

        logger.info(`${this} ${ICE_RESTART_LOG_PREFIX} gen=${generation}: signalling our new local ICE `
            + `credentials (ufrag=${SDPUtil.getUfrag(localSDP.raw)})`);
        this.connection.sendIQ(transportInfo, null, this.newJingleErrorHandler(), IQ_TIMEOUT);
    }

    /**
     * Sends Jingle 'session-accept' message.
     *
     * @param {function()} success callback called when we receive 'RESULT' packet for the 'session-accept'.
     * @param {function(error)} failure called when we receive an error response or when the request has timed out.
     * @returns {void}
     */
    private _sendSessionAccept(success: () => void, failure: (error: IJingleError) => void, trace?: TraceParentExtension) {
        // NOTE: since we're just reading from it, we don't need to be within
        //  the modification queue to access the local description
        const localSDP = new SDP(this.peerconnection.localDescription.sdp, this.isP2P);
        const accept = $iq({ to: this.remoteJid,
            type: 'set' })
            .c('jingle', {
                action: 'session-accept',
                initiator: this.initiatorJid,
                responder: this.responderJid,
                sid: this.sid,
                xmlns: 'urn:xmpp:jingle:1'
            });

        if (this.webrtcIceTcpDisable) {
            localSDP.removeTcpCandidates = true;
        }
        if (this.webrtcIceUdpDisable) {
            localSDP.removeUdpCandidates = true;
        }
        if (this.failICE) {
            localSDP.failICE = true;
        }
        if (typeof this.options.channelLastN === 'number' && this.options.channelLastN >= 0) {
            // @ts-ignore will be fixed after merge of sdp
            localSDP.initialLastN = this.options.channelLastN;
        }
        if (trace != null) {
            accept.c(trace.ELEMENT, trace.asAttributes()).up();
        }

        // Report the version of the library to the focus, which uses it for logging. Only for the session with the
        // focus, a peer does not need it.
        if (!this.isP2P) {
            accept.c('client-version', {
                version: COMMIT_HASH,
                xmlns: 'http://jitsi.org/protocol/focus'
            }).up();
        }
        localSDP.toJingle(
            accept,
            this.initiatorJid === this.localJid ? 'initiator' : 'responder');

        logger.info(`${this} Sending session-accept`);
        logger.debug(accept.tree());
        this.connection.sendIQ(accept,
            success,
            this.newJingleErrorHandler(error => {
                failure(error);

                // 'session-accept' is a critical timeout and we'll
                // have to restart
                this.room.eventEmitter.emit(
                    XMPPEvents.SESSION_ACCEPT_TIMEOUT, this);
            }),
            IQ_TIMEOUT);

        // XXX Videobridge needs WebRTC's answer (ICE ufrag and pwd, DTLS
        // fingerprint and setup) ASAP in order to start the connection
        // establishment.
        //
        // FIXME Flushing the connection at this point triggers an issue with
        // BOSH request handling in Prosody on slow connections.
        //
        // The problem is that this request will be quite large and it may take
        // time before it reaches Prosody. In the meantime Strophe may decide
        // to send the next one. And it was observed that a small request with
        // 'transport-info' usually follows this one. It does reach Prosody
        // before the previous one was completely received. 'rid' on the server
        // is increased and Prosody ignores the request with 'session-accept'.
        // It will never reach Jicofo and everything in the request table is
        // lost. Removing the flush does not guarantee it will never happen, but
        // makes it much less likely('transport-info' is bundled with
        // 'session-accept' and any immediate requests).
        //
        // this.connection.flush();
    }

    /**
     * Sends 'session-initiate' to the remote peer.
     *
     * NOTE this method is synchronous and we're not waiting for the RESULT
     * response which would delay the startup process.
     *
     * @param {string} offerSdp  - The local session description which will be used to generate an offer.
     * @returns {void}
     */
    private _sendSessionInitiate(offerSdp: string): void {
        let init = $iq({
            to: this.remoteJid,
            type: 'set'
        }).c('jingle', {
            action: 'session-initiate',
            initiator: this.initiatorJid,
            sid: this.sid,
            xmlns: 'urn:xmpp:jingle:1'
        });

        new SDP(offerSdp, this.isP2P).toJingle(
            init,
            this.isInitiator ? 'initiator' : 'responder');
        init = init.tree();
        logger.debug(`${this} Session-initiate: `, init);
        this.connection.sendIQ(init,
            () => {
                logger.info(`${this} Got RESULT for "session-initiate"`);
            },
            error => {
                handleStropheError(error, {
                    isP2P: this.isP2P,
                    operation: 'session-initiate',
                    remoteJid: this.remoteJid,
                    roomJid: this.room?.roomjid,
                    session: this.toString(),
                    sid: this.sid,
                    userJid: this.connection.jid
                });
            },
            IQ_TIMEOUT);
    }


    /**
     * Method returns function(errorResponse) which is a callback to be passed to Strophe connection.sendIQ method. An
     * 'error' structure is created that is passed as 1st argument to given <tt>failureCb</tt>. The format of this
     * structure is as follows:
     * {
     *  code: {XMPP error response code}
     *  reason: {the name of XMPP error reason element or 'timeout' if the
      *          request has timed out within <tt>IQ_TIMEOUT</tt> milliseconds}
     *  source: {request.tree() that provides original request}
     *  session: {this JingleSessionPC.toString()}
     * }
     * @param failureCb function(error) called when error response was returned or when a timeout has occurred.
     * @returns {function(this:JingleSessionPC)}
     */
    private newJingleErrorHandler(failureCb?: (error: IJingleError) => void): ErrorCallback {
        return errResponse => {
            const error: IJingleError = {
                code: undefined,
                msg: undefined,
                reason: undefined,
                session: undefined
            };

            if (errResponse instanceof Element) {
                // Get XMPP error code and condition(reason)
                const errorElSel = findFirst(errResponse, 'error');

                if (errorElSel) {
                    error.code = getAttribute(errorElSel, 'code');
                    const errorResponseChildren = errorElSel.children;

                    if (errorResponseChildren.length) {
                        error.reason = errorResponseChildren[0].tagName;
                    }
                }
            }

            if (!errResponse) {
                error.reason = 'timeout';
            }

            // When remote peer decides to terminate the session, but it still has few messages on the queue for
            // processing, it will first send us 'session-terminate' (we enter ENDED) and then follow with
            // 'item-not-found' for the queued requests. These 'item-not-found' errors can be ignored.
            const ignoreErrors = this.state === JingleSessionState.ENDED && error?.reason === 'item-not-found';

            if (!ignoreErrors) {
                failureCb?.(error);

                // Call handleStropheError for centralized error logging and analytics.
                handleStropheError(errResponse, {
                    isP2P: this.isP2P,
                    operation: 'Jingle IQ',
                    remoteJid: this.remoteJid,
                    roomJid: this.room?.roomjid,
                    session: this.toString(),
                    sid: this.sid,
                    state: this.state,
                    userJid: this.connection.jid
                });
            }
        };
    }

    /**
     * Figures out added/removed ssrcs and sends updated IQs to the remote peer or Jicofo.
     *
     * @param oldSDP SDP object for old description.
     * @param newSDP SDP object for new description.
     * @returns {void}
     */
    private notifyMySSRCUpdate(oldSDP: SDP, newSDP: SDP): void {
        if (this.state !== JingleSessionState.ACTIVE) {
            logger.warn(`${this} Skipping SSRC update in '${this.state} ' state.`);

            return;
        }

        if (!this.connection.connected) {
            // The goal is to compare the oldest SDP with the latest one upon reconnect
            if (!this._cachedOldLocalSdp) {
                this._cachedOldLocalSdp = oldSDP;
            }
            this._cachedNewLocalSdp = newSDP;
            logger.warn(`${this} Not sending SSRC update while the signaling is disconnected`);

            return;
        }

        this._cachedOldLocalSdp = undefined;
        this._cachedNewLocalSdp = undefined;

        const getSignaledSourceInfo = sdpDiffer => {
            const newMedia = sdpDiffer.getNewMedia();
            let ssrcs = [];
            let mediaType = null;
            const sourceNames = new Set<string>();

            // It is assumed that sources are signaled one at a time.
            Object.keys(newMedia).forEach(mediaIndex => {
                const signaledSsrcs = Object.keys(newMedia[mediaIndex].ssrcs);

                mediaType = newMedia[mediaIndex].mediaType;
                if (signaledSsrcs?.length) {
                    ssrcs = ssrcs.concat(signaledSsrcs);
                    signaledSsrcs.forEach(ssrcNum => {
                        const sourceName = SDPUtil.parseSourceNameLine(newMedia[mediaIndex].ssrcs[ssrcNum].lines);

                        if (sourceName) {
                            sourceNames.add(sourceName);
                        }
                    });
                }
            });

            return {
                mediaType,
                sourceNames: Array.from(sourceNames),
                ssrcs
            };
        };

        // send source-remove IQ.
        let sdpDiffer = new SDPDiffer(newSDP, oldSDP, this.isP2P);
        const remove = $iq({ to: this.remoteJid,
            type: 'set' })
            .c('jingle', {
                action: 'source-remove',
                initiator: this.initiatorJid,
                sid: this.sid,
                xmlns: 'urn:xmpp:jingle:1'
            }
            );

        sdpDiffer.toJingle(remove);

        // context a common object for one run of ssrc update (source-add and source-remove) so we can match them if we
        // need to
        const ctx = {};
        const removedSsrcInfo = getSignaledSourceInfo(sdpDiffer);

        if (removedSsrcInfo.ssrcs.length) {
            // Source-remove should never happen on a P2P connection. If it does, the browser has likely
            // regenerated SSRCs for an existing source. Sending source-remove on P2P can cause the remote track to
            // stop rendering (https://bugzilla.mozilla.org/show_bug.cgi?id=1768729), so terminate the P2P session and
            // fall back to JVB instead.
            if (this.isP2P) {
                logger.warn(`${this} Unexpected source-remove on P2P for ${removedSsrcInfo.mediaType}`
                    + ` ssrcs=${removedSsrcInfo.ssrcs} - terminating P2P session`);
                this.room.eventEmitter.emit(XMPPEvents.P2P_TERMINATION_REQUIRED, this);

                return;
            }

            // Log only the SSRCs instead of the full IQ.
            logger.info(`${this} Sending source-remove for ${removedSsrcInfo.mediaType}`
                + ` ssrcs=${removedSsrcInfo.ssrcs}`);
            this.connection.sendIQ(
                remove,
                () => {
                    this.room.eventEmitter.emit(XMPPEvents.SOURCE_REMOVE, this, ctx);
                },
                this.newJingleErrorHandler(error => {
                    this.room.eventEmitter.emit(XMPPEvents.SOURCE_REMOVE_ERROR, this, error, ctx);
                }),
                IQ_TIMEOUT);
        }

        // send source-add IQ.
        sdpDiffer = new SDPDiffer(oldSDP, newSDP, this.isP2P);
        const add = $iq({ to: this.remoteJid,
            type: 'set' })
            .c('jingle', {
                action: 'source-add',
                initiator: this.initiatorJid,
                sid: this.sid,
                xmlns: 'urn:xmpp:jingle:1'
            }
            );

        sdpDiffer.toJingle(add);
        const addedSsrcInfo = getSignaledSourceInfo(sdpDiffer);

        if (addedSsrcInfo.ssrcs.length) {
            // Log only the SSRCs instead of the full IQ.
            logger.info(`${this} Sending source-add for ${addedSsrcInfo.mediaType} ssrcs=${addedSsrcInfo.ssrcs}`);
            this.connection.sendIQ(
                add,
                () => {
                    this.room.eventEmitter.emit(XMPPEvents.SOURCE_ADD, this, ctx);
                },
                this.newJingleErrorHandler(error => {
                    this.room.eventEmitter.emit(
                        XMPPEvents.SOURCE_ADD_ERROR,
                        this,
                        error,
                        addedSsrcInfo.mediaType,
                        ctx,
                        addedSsrcInfo.sourceNames);
                }),
                IQ_TIMEOUT);
        }
    }


    /**
     * Handles XMPP connection state changes. Resends any session updates that were cached while the XMPP connection
     * was down.
     *
     * @param {Strophe.Status} status - The new status.
     * @returns {void}
     */
    private onXmppStatusChanged(status: Strophe.Status): void {
        if (status === XmppConnection.Status.CONNECTED && this._cachedOldLocalSdp) {
            logger.info(`${this} Sending SSRC update on reconnect`);
            this.notifyMySSRCUpdate(
                this._cachedOldLocalSdp,
                this._cachedNewLocalSdp);
        }
    }


    /**
     * This is a setRemoteDescription/setLocalDescription cycle which starts at converting Strophe Jingle IQ into
     * remote offer SDP. Once converted, setRemoteDescription, createAnswer and setLocalDescription calls follow.
     *
     * @param jingleOfferAnswerIq element pointing to the jingle element of the offer (or answer) IQ
     * @param success callback called when sRD/sLD cycle finishes successfully.
     * @param failure callback called with an error object as an argument if we fail at any point during setRD,
     * createAnswer, setLD.
     * @param {Array<JitsiLocalTrack>} [localTracks] the optional list of the local tracks that will be added, before
     * the offer/answer cycle executes (for the local track addition to be an atomic operation together with the
     * offer/answer).
     * @returns {void}
     */
    private setOfferAnswerCycle(jingleOfferAnswerIq: Element, success: () => void, failure: (error: Error) => void, localTracks: JitsiLocalTrack[] = []): void {
        logger.debug(`${this} Executing setOfferAnswerCycle task`);

        const addTracks = [];
        const audioTracks = localTracks.filter(track => track.getType() === MediaType.AUDIO);
        const videoTracks = localTracks.filter(track => track.getType() === MediaType.VIDEO);
        let tracks = localTracks;

        // Add only 1 video track at a time. Adding 2 or more video tracks to the peerconnection at the same time
        // makes the browser go into a renegotiation loop by firing 'negotiationneeded' event after every
        // renegotiation.
        if (videoTracks.length > 1) {
            tracks = [ ...audioTracks, videoTracks[0] ];
        }
        for (const track of tracks) {
            addTracks.push(this.peerconnection.addTrack(track, this.isInitiator));
        }
        const newRemoteSdp = this._processNewJingleOfferIq(jingleOfferAnswerIq);
        const bridgeSession = findFirst(jingleOfferAnswerIq, ':scope>bridge-session[*|xmlns="http://jitsi.org/protocol/focus"]');
        const bridgeSessionId = getAttribute(bridgeSession, 'id');

        if (bridgeSessionId !== this._bridgeSessionId) {
            this._bridgeSessionId = bridgeSessionId;
        }

        Promise.all(addTracks)
            .then(() => this._renegotiate(newRemoteSdp.raw))
            .then(() => {
                this.peerconnection.processLocalSdpForTransceiverInfo(tracks);
                if (this.state === JingleSessionState.PENDING) {
                    this.state = JingleSessionState.ACTIVE;

                    // #1 Sync up video transfer active/inactive only after the initial O/A cycle. We want to
                    // adjust the video media direction only in the local SDP and the Jingle contents direction
                    // included in the initial offer/answer is mapped to the remote SDP. Jingle 'content-modify'
                    // IQ is processed in a way that it will only modify local SDP when remote peer is no longer
                    // interested in receiving video content. Changing media direction in the remote SDP will mess
                    // up our SDP translation chain (simulcast, video mute, RTX etc.)
                    // #2 Sends the max frame height if it was set, before the session-initiate/accept
                    if (this.isP2P && (!this._localSendReceiveVideoActive || this._sourceReceiverConstraints)) {
                        this._sendContentModify();
                    }
                }

            })
            .then(() => {
                logger.debug(`${this} setOfferAnswerCycle task done`);
                success();
            })
            .catch(error => {
                // The session was closed while the offer/answer was in progress, there is nothing to report.
                if (this.state === JingleSessionState.ENDED) {
                    logger.info(`${this} setOfferAnswerCycle aborted, the session has ended: ${error}`);

                    return;
                }
                logger.error(`${this} setOfferAnswerCycle task failed: ${error}`);
                failure(error);
            });
    }

    /**
     * Asks Jicofo to restart ICE for this endpoint on the bridge, by sending a Jingle 'session-info' carrying a
     * `<bridge-session ice-restart="true"/>`. Jicofo forwards the request to the bridge over colibri2; the bridge
     * creates a NEW ICE agent with fresh credentials while the old one keeps carrying media, and its transport
     * comes back to us as a 'transport-info' tagged with an `ice-generation`, handled by
     * {@link onBridgeIceRestartTransport} - that is where the restart is actually applied.
     *
     * Grep the logs for `[ice-restart]` to follow a restart end to end.
     *
     * @param {IceRestartReason} reason - why the restart was requested, for the logs.
     * @returns {Promise<void>} - resolves when Jicofo has acknowledged the request, rejects if it did not accept
     * it (which is the signal to fall back to a full session restart).
     */
    public restartIce(reason: IceRestartReason = IceRestartReason.API): Promise<void> {
        if (this.isP2P) {
            return Promise.reject(new Error('an in-place ICE restart is only supported for the JVB session'));
        }

        if (!this._bridgeSessionId) {
            return Promise.reject(new Error('no bridge session ID is known for this session'));
        }

        if (!this._assertNotEnded()) {
            return Promise.reject(new Error('the session has ended'));
        }

        this._iceRestartT0 = window.performance.now();
        this._startIceRestartStatsSampler();

        const sessionInfo = $iq({ to: this.remoteJid, type: 'set' })
            .c('jingle', {
                action: 'session-info',
                initiator: this.initiatorJid,
                sid: this.sid,
                xmlns: 'urn:xmpp:jingle:1'
            })
            .c('bridge-session', {
                'ice-restart': true,
                'id': this._bridgeSessionId,
                'xmlns': 'http://jitsi.org/protocol/focus'
            })
            .up();

        logger.info(`${this} ${ICE_RESTART_LOG_PREFIX} requesting an in-place ICE restart, reason=${reason}, `
            + `bridgeSession=${this._bridgeSessionId}, lastAppliedGeneration=${this._lastIceGeneration}`);
        Statistics.sendAnalytics(createJingleEvent(
            AnalyticsEvents.ACTION_JINGLE_ICE_RESTART_REQUESTED, {
                p2p: this.isP2P,
                reason
            }));
        RTCStats.sendStatsEntry(RTCStatsEvents.ICE_RESTART_REQUESTED_EVENT, null, { reason });

        return new Promise<void>((resolve, reject) => {
            this.connection.sendIQ(
                sessionInfo,
                () => {
                    logger.info(`${this} ${ICE_RESTART_LOG_PREFIX} the ICE restart request was accepted`);
                    resolve();
                },
                this.newJingleErrorHandler(error => {
                    logger.warn(`${this} ${ICE_RESTART_LOG_PREFIX} the ICE restart request was rejected: `
                        + `${JSON.stringify(error)}`);
                    reject(new Error(error?.reason ?? error?.msg ?? 'the ICE restart request was rejected'));
                }),
                IQ_TIMEOUT);
        });
    }

    /**
     * Applies the bridge's new ICE transport for an in-place ICE restart. Called for a Jingle 'transport-info'
     * whose `<transport>` carries an `ice-generation` attribute, which marks it as the transport of a NEW ICE
     * agent the bridge created in response to {@link restartIce} (as opposed to plain trickled candidates).
     *
     * The whole thing runs as a single modification queue task:
     *  1. the generation is checked against the last one applied, and anything not strictly newer is dropped
     *     (pushes can be duplicated or reordered);
     *  2. a patched offer is built from the current remote description with the bridge's new ICE credentials
     *     substituted in and ALL candidate lines stripped;
     *  3. that offer is applied and answered with a real `createAnswer()` - we stay the answerer, so the restart
     *     is entirely local and needs no signalling round trip on the critical path. The browser rotates our own
     *     ICE credentials as part of answering;
     *  4. only THEN are the bridge's new candidates trickled in with `addIceCandidate()`. Adding them as part of
     *     the offer in step 2 would make libwebrtc destroy and rebuild the selected candidate pair synchronously,
     *     which is exactly the media freeze the make-before-break design exists to avoid;
     *  5. our new local ICE credentials are signalled back, tagged with the same generation - the bridge is the
     *     controlling agent and needs them to authenticate its connectivity checks.
     *
     * @param {Element} transportEl - the `<transport>` element of the incoming 'transport-info'.
     * @returns {void}
     */
    public onBridgeIceRestartTransport(transportEl: Element): void {
        const generation = Number(transportEl.getAttribute('ice-generation'));
        const ufrag = transportEl.getAttribute('ufrag');
        const pwd = transportEl.getAttribute('pwd');
        const candidates = this._parseIceCandidates(findAll(transportEl, ':scope>candidate'));

        if (!Number.isInteger(generation) || generation <= 0) {
            logger.error(`${this} ${ICE_RESTART_LOG_PREFIX} ignoring a bridge transport with an invalid ICE `
                + `generation (${transportEl.getAttribute('ice-generation')})`);

            return;
        }

        if (!ufrag || !pwd) {
            logger.error(`${this} ${ICE_RESTART_LOG_PREFIX} gen=${generation}: ignoring a bridge transport with `
                + 'incomplete ICE credentials');

            return;
        }

        logger.info(`${this} ${ICE_RESTART_LOG_PREFIX} gen=${generation}: received the bridge's new transport, `
            + `ufrag=${ufrag}, candidates=${candidates.length}`);

        if (this._iceRestartT0 === null) {
            this._iceRestartT0 = window.performance.now();
            this._startIceRestartStatsSampler();
        }

        const t0 = this._iceRestartT0;
        const dt = () => Math.round(window.performance.now() - t0);

        const workFunction = async (finishedCallback: (err?: Error) => void) => {
            try {
                if (generation <= this._lastIceGeneration) {
                    logger.warn(`${this} ${ICE_RESTART_LOG_PREFIX} gen=${generation}: ignoring a stale bridge `
                        + `transport, generation ${this._lastIceGeneration} has already been applied`);
                    finishedCallback();

                    return;
                }

                const pc = this.peerconnection.peerconnection;
                const remoteSdp = this.peerconnection.remoteDescription?.sdp;

                if (!remoteSdp) {
                    throw new Error('there is no current remote description');
                }

                logger.info(`${this} ${ICE_RESTART_LOG_PREFIX} gen=${generation} t+${dt()}ms: applying, `
                    + `signalingState=${pc.signalingState}, iceConnectionState=${pc.iceConnectionState}`);
                this._lastIceGeneration = generation;

                // Allow the candidates the browser gathers for the new generation to be signalled.
                this.lasticecandidate = false;

                const patchedOffer = SDPUtil.replaceIceCredentialsAndStripCandidates(remoteSdp, ufrag, pwd);

                // Drive the offer/answer through the regular renegotiation path rather than calling
                // setRemoteDescription/createAnswer/setLocalDescription directly: it keeps
                // TraceablePeerConnection's own view of the session consistent, and it signals any SSRCs the
                // browser regenerates while answering, which would otherwise go unsignalled.
                await this._renegotiate(patchedOffer);
                logger.info(`${this} ${ICE_RESTART_LOG_PREFIX} gen=${generation} t+${dt()}ms: the patched offer `
                    + `was applied (candidates stripped) and answered, signalingState=${pc.signalingState}`);

                // The candidates must be added only now, after the offer/answer cycle has completed. Adding them
                // together with the new credentials tears down the selected pair and breaks make-before-break, see
                // SDPUtil.replaceIceCredentialsAndStripCandidates and https://issues.webrtc.org/issues/543082385
                await this._addIceCandidatesToPeerConnection(candidates);
                logger.info(`${this} ${ICE_RESTART_LOG_PREFIX} gen=${generation} t+${dt()}ms: `
                    + `${candidates.length} of the bridge's candidates were added`);

                this._sendIceRestartTransportInfo(
                    new SDP(this.peerconnection.localDescription.sdp), generation);

                Statistics.sendAnalytics(createJingleEvent(AnalyticsEvents.ACTION_JINGLE_ICE_RESTART_SUCCESS, {
                    p2p: this.isP2P,
                    value: this.sid
                }));
                RTCStats.sendStatsEntry(RTCStatsEvents.ICE_RESTART_APPLIED_EVENT, null, { generation });
                logger.info(`${this} ${ICE_RESTART_LOG_PREFIX} gen=${generation} t+${dt()}ms: done`);
                finishedCallback();
            } catch (error) {
                logger.error(`${this} ${ICE_RESTART_LOG_PREFIX} gen=${generation} t+${dt()}ms: failed`, error);
                finishedCallback(error as Error);
            } finally {
                // The stats sampler, when it is enabled, owns _iceRestartT0 and resets it when it is done.
                if (this._iceRestartStatsTimer === null) {
                    this._iceRestartT0 = null;
                }
            }
        };

        this.modificationQueue.push(workFunction, (error?: Error) => {
            if (error && !(error instanceof ClearedQueueError)) {
                logger.error(`${this} ${ICE_RESTART_LOG_PREFIX} gen=${generation}: the task failed: ${error}`);
            }
        });
    }

    /**
     * Accepts incoming Jingle 'session-initiate' and should send 'session-accept' in result.
     *
     * @param jingleOffer element pointing to the jingle element of the offer IQ
     * @param success callback called when we accept incoming session successfully and receive RESULT packet to
     * 'session-accept' sent.
     * @param failure function(error) called if for any reason we fail to accept the incoming offer. 'error' argument
     * can be used to log some details about the error.
     * @param {Array<JitsiLocalTrack>} [localTracks] the optional list of the local tracks that will be added, before
     * the offer/answer cycle executes. We allow the localTracks to optionally be passed in so that the addition of the
     * local tracks and the processing of the initial offer can all be done atomically. We want to make sure that any
     * other operations which originate in the XMPP Jingle messages related with this session to be executed with an
     * assumption that the initial offer/answer cycle has been executed already.
     */
    public override acceptOffer(
            jingleOffer: Element,
            success: () => void,
            failure: (error: any) => void,
            localTracks: JitsiLocalTrack[] = []): void {
        const trace = TraceParentExtension.fromElement(jingleOffer);

        this.setOfferAnswerCycle(
            jingleOffer,
            () => {
                // FIXME we may not care about RESULT packet for session-accept
                // then we should either call 'success' here immediately or
                // modify sendSessionAccept method to do that
                this._sendSessionAccept(() => {
                    // Start processing tasks on the modification queue.
                    logger.debug(`${this} Resuming the modification queue after session is established!`);
                    this.modificationQueue.resume();

                    success();
                    this.room.eventEmitter.emit(XMPPEvents.SESSION_ACCEPT, this);

                    // The first video track is added to the peerconnection and signaled as part of the session-accept.
                    // Add secondary video tracks (that were already added to conference) to the peerconnection here.
                    // This will happen when someone shares a secondary source to a two people call, the other user
                    // leaves and joins the call again, a new peerconnection is created for p2p/jvb connection. At this
                    // point, there are 2 video tracks which need to be signaled to the remote peer.
                    const videoTracks = localTracks.filter(track => track.getType() === MediaType.VIDEO);

                    videoTracks.length && videoTracks.splice(0, 1);
                    videoTracks.length && this.addTracks(videoTracks);
                },
                error => {
                    failure(error);
                    this.room.eventEmitter.emit(XMPPEvents.SESSION_ACCEPT_ERROR, this, error);
                }, trace);
            },
            failure,
            localTracks);
    }

    /**
     * {@inheritDoc}
     */
    public override addIceCandidates(elem: Element): void {
        if (this.peerconnection.signalingState === 'closed') {
            logger.warn(`${this} Ignored add ICE candidate when in closed state`);

            return;
        }

        const iceCandidates = this._parseIceCandidates(findAll(elem, ':scope>content>transport>candidate'));

        if (!iceCandidates.length) {
            logger.error(`${this} No ICE candidates to add ?`);

            return;
        }

        // We want to have this task queued, so that we know it is executed,
        // after the initial sRD/sLD offer/answer cycle was done (based on
        // the assumption that candidates are spawned after the offer/answer
        // and XMPP preserves order).
        const workFunction = finishedCallback => {
            this._addIceCandidatesToPeerConnection(iceCandidates);

            finishedCallback();
            logger.debug(`${this} ICE candidates task finished`);
        };

        logger.debug(`${this} Queued add (${iceCandidates.length}) ICE candidates task`);
        this.modificationQueue.push(workFunction);
    }

    /**
     * Handles a Jingle source-add message for this Jingle session.
     *
     * @param {Array<Element>} elem an array of Jingle "content" elements.
     * @returns {Promise} resolved when the operation is done or rejected with an error.
     */
    public addRemoteStream(elem: Element[]): void {
        this._addOrRemoveRemoteStream(true /* add */, elem);
    }

    /**
     * Adds a new track to the peerconnection. This method needs to be called only when a secondary JitsiLocalTrack is
     * being added to the peerconnection for the first time.
     *
     * @param {Array<JitsiLocalTrack>} localTracks - Tracks to be added to the peer connection.
     * @returns {Promise<void>} that resolves when the track is successfully added to the peerconnection, rejected
     * otherwise.
     */
    public addTracks(localTracks: Nullable<JitsiLocalTrack[]> = null): Promise<void> {
        if (!localTracks?.length) {
            Promise.reject(new Error('No tracks passed'));
        }

        const replaceTracks = [];
        const workFunction = finishedCallback => {
            const remoteSdp = new SDP(this.peerconnection.remoteDescription.sdp, this.isP2P);
            const recvOnlyTransceiver = this.peerconnection.peerconnection.getTransceivers()
                    .find(t => t.receiver.track.kind === MediaType.VIDEO
                        && t.direction === MediaDirection.RECVONLY
                        && t.currentDirection === MediaDirection.RECVONLY);

            // Add transceivers by adding a new mline in the remote description for each track. Do not create a new
            // m-line if a recv-only transceiver exists in the p2p case. The new track will be attached to the
            // existing one in that case.
            for (const track of localTracks) {
                if (!this.isP2P || !recvOnlyTransceiver) {
                    remoteSdp.addMlineForNewSource(track.getType());
                }
            }

            this._renegotiate(remoteSdp.raw)
                .then(() => {
                    // Replace the tracks on the newly generated transceivers.
                    for (const track of localTracks) {
                        replaceTracks.push(this.peerconnection.replaceTrack(null, track));
                    }

                    return Promise.all(replaceTracks);
                })

                // Trigger a renegotiation here since renegotiations are suppressed at TPC.replaceTrack for screenshare
                // tracks. This is done here so that presence for screenshare tracks is sent before signaling.
                .then(() => this._renegotiate())
                .then(() => finishedCallback(), error => finishedCallback(error));
        };

        return new Promise((resolve, reject) => {
            logger.debug(`${this} Queued renegotiation after addTrack`);

            this.modificationQueue.push(
                workFunction,
                error => {
                    if (error) {
                        if (error instanceof ClearedQueueError) {
                            // The session might have been terminated before the task was executed, making it obsolete.
                            logger.debug(`${this} renegotiation after addTrack aborted: session terminated`);
                            resolve();

                            return;
                        }
                        logger.error(`${this} renegotiation after addTrack error`, error);
                        reject(error);
                    } else {
                        logger.debug(`${this} renegotiation after addTrack executed - OK`);
                        resolve();
                    }
                });
        });
    }

    /**
     * Adds local track back to the peerconnection associated with this session.
     *
     * @param {JitsiLocalTrack} track - the local track to be added back to the peerconnection.
     * @return {Promise} a promise that will resolve once the local track is added back to this session and
     * renegotiation succeeds (if its warranted). Will be rejected with a <tt>string</tt> that provides some error
     * details in case something goes wrong.
     * @returns {Promise<void>}
     */
    public addTrackToPc(track: JitsiLocalTrack): Promise<void> {
        return this._addRemoveTrack(false /* add */, track)
            .then(async () => {
                // Configure the video encodings after the track is unmuted. If the user joins the call muted and
                // unmutes it the first time, all the parameters need to be configured.
                if (track.isVideoTrack()) {
                    await this.peerconnection.configureVideoSenderEncodings(track);
                }
            });
    }

    /**
     * Closes the underlying peerconnection and shuts down the modification queue.
     *
     * @returns {void}
     */
    public close(): void {
        // A second close() would clear the queued PC close task before it runs.
        if (this.state === JingleSessionState.ENDED) {
            return;
        }

        this.state = JingleSessionState.ENDED;
        this.establishmentDuration = undefined;

        // Synthetic source kinds are signaled per bridge session; the next JVB session re-signals them.
        !this.isP2P && this._signalingLayer?.clearSyntheticSourceKinds();

        this._audioWedgeDetector?.stop();
        this._audioWedgeDetector = null;
        this._mediaConnectivityMonitor?.dispose();
        this._mediaConnectivityMonitor = null;
        this._removeSelectedCandidatePairListener?.();
        this._removeSelectedCandidatePairListener = null;

        if (this._iceRestartStatsTimer !== null) {
            window.clearInterval(this._iceRestartStatsTimer);
            this._iceRestartStatsTimer = null;
        }
        this._iceRestartT0 = null;

        if (this.peerconnection) {
            this.peerconnection.onicecandidate = null;
            this.peerconnection.onicecandidateerror = null;
            this.peerconnection.oniceconnectionstatechange = null;
            this.peerconnection.onnegotiationneeded = null;
            this.peerconnection.onsignalingstatechange = null;
        }

        logger.debug(`${this} Clearing modificationQueue`);

        // Remove any pending tasks from the queue
        this.modificationQueue.clear();

        logger.debug(`${this} Queued PC close task`);
        this.modificationQueue.push(finishCallback => {
            // do not try to close if already closed.
            this.peerconnection && this.peerconnection.close();
            finishCallback();
            logger.debug(`${this} PC close task done!`);
        });

        logger.debug(`${this} Shutdown modificationQueue!`);

        // No more tasks can go in after the close task
        this.modificationQueue.shutdown();

        // The queue stays paused until the session is established, so resume it or the close task never runs.
        this.modificationQueue.resume();
    }

    /**
     * @inheritDoc
     * @param {JingleSessionPCOptions} options  - a set of config options.
     * @returns {void}
     */
    public override doInitialize(options: IJingleSessionPCOptions): void {
        this.failICE = Boolean(options.testing?.failICE);
        this.lasticecandidate = false;
        this.options = options;

        /**
         * {@code true} if reconnect is in progress.
         * @type {boolean}
         */
        this.isReconnect = false;

        /**
         * Set to {@code true} if the connection was ever stable
         * @type {boolean}
         */
        this.wasstable = false;
        this.webrtcIceUdpDisable = Boolean(options.webrtcIceUdpDisable);
        this.webrtcIceTcpDisable = Boolean(options.webrtcIceTcpDisable);

        const pcOptions = {
            audioQuality: options.audioQuality,
            capScreenshareBitrate: undefined,
            codecSettings: options.codecSettings,
            disableRtx: options.disableRtx,
            disableSimulcast: this.isP2P ? true : options.disableSimulcast,
            enableInsertableStreams: options.enableInsertableStreams,
            forceTurnRelay: options.forceTurnRelay,
            maxstats: undefined,
            startSilent: undefined,
            usesCodecSelectionAPI: undefined,
            videoQuality: undefined
        };

        if (options.gatherStats) {
            pcOptions.maxstats = DEFAULT_MAX_STATS;
        }
        pcOptions.usesCodecSelectionAPI = this.usesCodecSelectionAPI
            = browser.supportsCodecSelectionAPI()
            && (options.testing?.enableCodecSelectionAPI ?? true)
            && !this.isP2P;

        if (options.videoQuality) {
            const settings = Object.entries(options.videoQuality)
            .map(entry => {
                entry[0] = entry[0].toLowerCase();

                return entry;
            });

            pcOptions.videoQuality = Object.fromEntries(settings);
        }

        if (!this.isP2P) {
            // Do not send lower spatial layers for low fps screenshare and enable them only for high fps screenshare.
            pcOptions.capScreenshareBitrate = !(options.desktopSharingFrameRate?.max > SS_DEFAULT_FRAME_RATE);
        }

        if (options.startSilent) {
            pcOptions.startSilent = true;
        }

        this.peerconnection
            = this.rtc.createPeerConnection(
                    this._signalingLayer,
                    this.pcConfig,
                    this.isP2P,
                    pcOptions);

        this._mediaConnectivityMonitor = new MediaConnectivityMonitor({
            checkingTimeout: this.options.mediaConnectivity?.checkingTimeout,
            getStats: () => this.peerconnection.getStats(),
            iceServers: (this.pcConfig as RTCConfiguration)?.iceServers,
            isP2P: this.isP2P,
            onChange: connectivity => {
                const { candidates, iceServerErrors, p2p, reasons, selectedPair, status } = connectivity;

                Statistics.sendAnalytics(
                    AnalyticsEvents.MEDIA_CONNECTIVITY_CHANGED,
                    {
                        'host_candidates': candidates.host,
                        'ice_server_errors': iceServerErrors.length,
                        'local_candidate_type': selectedPair?.localType,
                        p2p,
                        protocol: selectedPair?.protocol,
                        reasons: reasons.join(','),
                        'relay_candidates': candidates.relay,
                        'relay_protocol': selectedPair?.relayProtocol,
                        rtt: selectedPair?.rtt,
                        'srflx_candidates': candidates.srflx,
                        status
                    });
                this.room.eventEmitter.emit(XMPPEvents.MEDIA_CONNECTIVITY_CHANGED, this, connectivity);
            }
        });
        this.peerconnection.onicecandidateerror = ev => this._mediaConnectivityMonitor?.onCandidateError(ev);
        this._removeSelectedCandidatePairListener = this.rtc.addCancellableListener(
            RTCEvents.SELECTED_CANDIDATE_PAIR_STATS,
            (tpc: TraceablePeerConnection, selected: Optional<ISelectedCandidatePairStats>) => {
                tpc === this.peerconnection && this._mediaConnectivityMonitor?.onSelectedCandidatePair(selected);
            });

        this.peerconnection.onicecandidate = ev => {
            if (!ev) {
                // There was an incomplete check for ev before which left
                // the last line of the function unprotected from a potential
                // throw of an exception. Consequently, it may be argued that
                // the check is unnecessary. Anyway, I'm leaving it and making
                // the check complete.
                return;
            }

            // XXX this is broken, candidate is not parsed.
            const candidate = ev.candidate;
            const now = window.performance.now();

            if (this._iceRestartT0 !== null && this.options?.testing?.debugIceRestart) {
                const t = Math.round(now - this._iceRestartT0);

                if (candidate) {
                    logger.info(`${this} ${ICE_RESTART_LOG_PREFIX} gen=${this._lastIceGeneration} t+${t}ms: `
                        + `local candidate gathered (${candidate.type}/${candidate.protocol}, `
                        + `mid=${candidate.sdpMid})`);
                } else {
                    logger.info(`${this} ${ICE_RESTART_LOG_PREFIX} gen=${this._lastIceGeneration} t+${t}ms: `
                        + 'end of local candidate gathering');
                }
            }

            if (candidate) {
                if (this._gatheringStartedTimestamp === null) {
                    this._gatheringStartedTimestamp = now;
                }

                // Discard candidates of disabled protocols.
                let protocol = candidate.protocol as string;

                if (typeof protocol === 'string') {
                    protocol = protocol.toLowerCase();
                    if (protocol === 'tcp' || protocol === 'ssltcp') {
                        if (this.webrtcIceTcpDisable) {
                            return;
                        }
                    } else if (protocol === 'udp') {
                        if (this.webrtcIceUdpDisable) {
                            return;
                        }
                    }
                }
            } else if (!this._gatheringReported) {
                // End of gathering
                Statistics.sendAnalytics(
                    AnalyticsEvents.ICE_DURATION,
                    {
                        initiator: this.isInitiator,
                        p2p: this.isP2P,
                        phase: 'gathering',
                        value: now - this._gatheringStartedTimestamp
                    });
                this._gatheringReported = true;
            }
            this._mediaConnectivityMonitor?.onLocalCandidate(candidate);
            if (this.isP2P) {
                this._sendIceCandidate(candidate);
            }
        };

        // Note there is a change in the spec about closed:
        // This value moved into the RTCPeerConnectionState enum in
        // the May 13, 2016 draft of the specification, as it reflects the state
        // of the RTCPeerConnection, not the signaling connection. You now
        // detect a closed connection by checking for connectionState to be
        // "closed" instead.
        // I suppose at some point this will be moved to onconnectionstatechange
        this.peerconnection.onsignalingstatechange = () => {
            if (this.peerconnection.signalingState === 'stable') {
                this.wasstable = true;
            } else if (this.peerconnection.signalingState === 'closed'
                || this.peerconnection.connectionState === 'closed') {
                this.room.eventEmitter.emit(XMPPEvents.SUSPEND_DETECTED, this);
            }
        };

        /**
         * The oniceconnectionstatechange event handler contains the code to
         * execute when the iceconnectionstatechange event, of type Event,
         * is received by this RTCPeerConnection. Such an event is sent when
         * the value of RTCPeerConnection.iceConnectionState changes.
         */
        this.peerconnection.oniceconnectionstatechange = () => {
            const now = window.performance.now();
            let isStable = false;

            if (!this.isP2P) {
                this.room.connectionTimes[
                    `ice.state.${this.peerconnection.iceConnectionState}`]
                    = now;
            }
            logger.info(`(TIME) ICE ${this.peerconnection.iceConnectionState} ${this.isP2P ? 'P2P' : 'JVB'}:\t`, now);

            Statistics.sendAnalytics(
                AnalyticsEvents.ICE_STATE_CHANGED,
                {
                    p2p: this.isP2P,
                    reconnect: this.isReconnect,
                    'signaling_state': this.peerconnection.signalingState,
                    state: this.peerconnection.iceConnectionState,
                    value: now
                });

            this.room.eventEmitter.emit(
                XMPPEvents.ICE_CONNECTION_STATE_CHANGED,
                this,
                this.peerconnection.iceConnectionState);
            this._mediaConnectivityMonitor?.onIceConnectionStateChange(
                this.peerconnection.iceConnectionState as RTCIceConnectionState);
            switch (this.peerconnection.iceConnectionState) {
            case 'checking':
                this._iceCheckingStartedTimestamp = now;
                break;
            case 'connected':
            case 'completed':
                // Informs interested parties that the connection has been restored. This includes the case when
                // media connection to the bridge has been restored after an ICE failure by using session-terminate.
                if (this.peerconnection.signalingState === 'stable') {
                    isStable = true;
                    this.room.eventEmitter.emit(XMPPEvents.CONNECTION_RESTORED, this);
                }

                this._maybeStartAudioWedgeDetector();

                // Add a workaround for an issue on chrome in Unified plan when the local endpoint is the offerer.
                // The 'signalingstatechange' event for 'stable' is handled after the 'iceconnectionstatechange' event
                // for 'completed' is handled by the client. This prevents the client from firing a
                // CONNECTION_ESTABLISHED event for the p2p session. As a result, the offerer continues to stay on the
                // jvb connection while the remote peer switches to the p2p connection breaking the media flow between
                // the endpoints.
                // TODO - file a chromium bug and add the information here.
                if (!this.wasConnected
                    && (this.wasstable
                        || isStable
                        || (this.isInitiator && (browser.isChromiumBased() || browser.isReactNative())))) {

                    Statistics.sendAnalytics(
                        AnalyticsEvents.ICE_DURATION,
                        {
                            initiator: this.isInitiator,
                            p2p: this.isP2P,
                            phase: 'checking',
                            value: now - this._iceCheckingStartedTimestamp
                        });

                    // Switch between ICE gathering and ICE checking whichever
                    // started first (scenarios are different for initiator
                    // vs responder)
                    const iceStarted
                        = Math.min(
                            this._iceCheckingStartedTimestamp,
                            this._gatheringStartedTimestamp);

                    this.establishmentDuration = now - iceStarted;

                    Statistics.sendAnalytics(
                        AnalyticsEvents.ICE_DURATION,
                        {
                            initiator: this.isInitiator,
                            p2p: this.isP2P,
                            phase: 'establishment',
                            value: this.establishmentDuration
                        });

                    this.wasConnected = true;
                    this.room.eventEmitter.emit(
                        XMPPEvents.CONNECTION_ESTABLISHED, this);
                }
                this.isReconnect = false;
                break;
            case 'disconnected':
                this.isReconnect = true;

                // Informs interested parties that the connection has been
                // interrupted.
                if (this.wasstable) {
                    this.room.eventEmitter.emit(
                        XMPPEvents.CONNECTION_INTERRUPTED, this);
                }
                break;
            case 'failed':
                this.room.eventEmitter.emit(
                    XMPPEvents.CONNECTION_ICE_FAILED, this);
                break;
            }
        };


        /**
         * The connection state event is fired whenever the aggregate of underlying
         * transports change their state.
         */
        this.peerconnection.onconnectionstatechange = () => {
            const icestate = this.peerconnection.iceConnectionState;

            logger.info(`(TIME) ${this.isP2P ? 'P2P' : 'JVB'} PC state is now ${this.peerconnection.connectionState} `
                + `(ICE state ${this.peerconnection.iceConnectionState}):\t`, window.performance.now());

            switch (this.peerconnection.connectionState) {
            case 'failed':
                // Since version 76 Chrome no longer switches ICE connection
                // state to failed (see
                // https://bugs.chromium.org/p/chromium/issues/detail?id=982793
                // for details) we use this workaround to recover from lost connections
                if (icestate === 'disconnected') {
                    this._mediaConnectivityMonitor?.onIceFailed();
                    this.room.eventEmitter.emit(
                        XMPPEvents.CONNECTION_ICE_FAILED, this);
                }
                break;
            }
        };

        /**
         * The negotiationneeded event is fired whenever we shake the media on the
         * RTCPeerConnection object.
         */
        this.peerconnection.onnegotiationneeded = () => {
            const state = this.peerconnection.signalingState;
            const remoteDescription = this.peerconnection.remoteDescription;

            if (!this.isP2P
                && state === 'stable'
                && remoteDescription
                && typeof remoteDescription.sdp === 'string') {
                logger.info(`${this} onnegotiationneeded fired on ${this.peerconnection}`);

                const workFunction = async finishedCallback => {
                    try {
                        await this._renegotiate();
                        await this.peerconnection.configureAudioSenderEncodings();
                        finishedCallback();
                    } catch (error) {
                        finishedCallback(error);
                    }
                };

                this.modificationQueue.push(
                    workFunction,
                    error => {
                        if (error) {
                            logger.error(`${this} onnegotiationneeded error`, error);
                        } else {
                            logger.debug(`${this} onnegotiationneeded executed - OK`);
                        }
                    });
            }
        };
    }

    /**
     * Returns the ice connection state for the peer connection.
     *
     * @returns the ice connection state for the peer connection.
     */
    public getIceConnectionState(): RTCIceConnectionState {
        return this.peerconnection.getConnectionState();
    }

    /**
     * Returns the connectivity assessment of this session's ICE establishment.
     *
     * @returns {Optional<IMediaConnectivity>}
     */
    public getMediaConnectivity(): Optional<IMediaConnectivity> {
        return this._mediaConnectivityMonitor?.getConnectivity();
    }

    /**
     * Returns the preference for max frame height for the remote video sources.
     *
     * @returns {Optional<$Map<string, number>>}
     */
    public getRemoteSourcesRecvMaxFrameHeight(): Optional<ISourceFrameHeight[]> {
        if (this.isP2P) {
            return this.remoteSourceMaxFrameHeights;
        }

        return undefined;
    }

    /**
     * Creates an offer and sends Jingle 'session-initiate' to the remote peer.
     *
     * @param {Array<JitsiLocalTrack>} localTracks the local tracks that will be added, before the offer/answer cycle
     * executes (for the local track addition to be an atomic operation together with the offer/answer).
     * @returns {Promise<void>} that resolves when the offer is sent to the remote peer, rejected otherwise.
     */
    public async invite(localTracks: JitsiLocalTrack[] = []): Promise<void> {
        if (!this.isInitiator) {
            throw new Error('Trying to invite from the responder session');
        }
        logger.debug(`${this} Executing invite task`);

        const addTracks = [];

        for (const track of localTracks) {
            addTracks.push(this.peerconnection.addTrack(track, this.isInitiator));
        }

        try {
            await Promise.all(addTracks);
            const offerSdp = await this.peerconnection.createOffer(this.mediaConstraints as RTCOfferOptions);

            await this.peerconnection.setLocalDescription(offerSdp);
            this.peerconnection.processLocalSdpForTransceiverInfo(localTracks);
            this._sendSessionInitiate(this.peerconnection.localDescription.sdp);

            logger.debug(`${this} invite executed - OK`);
        } catch (error) {
            logger.error(`${this} invite error`, error);
            throw error;
        }
    }

    /**
     * Enables/disables local video based on 'senders' attribute of the video conent in 'content-modify' IQ sent by the
     * remote peer. Also, checks if the sourceMaxFrameHeight (as requested by the p2p peer) or the senders attribute of
     * the video content has changed and modifies the local video resolution accordingly.
     *
     * @param {Element} jingleContents - The content of the 'content-modify' IQ sent by the remote peer.
     * @returns {void}
     */
    public modifyContents(jingleContents: Element): void {
        const newVideoSenders = JingleSessionPC.parseVideoSenders(jingleContents);
        const sourceMaxFrameHeights = JingleSessionPC.parseSourceMaxFrameHeight(jingleContents);

        if (sourceMaxFrameHeights) {
            this.remoteSourceMaxFrameHeights = sourceMaxFrameHeights;
            this.eventEmitter.emit(MediaSessionEvents.REMOTE_SOURCE_CONSTRAINTS_CHANGED, this, sourceMaxFrameHeights);
        }

        if (newVideoSenders === null) {
            logger.error(`${this} - failed to parse video "senders" attribute in "content-modify" action`);

            return;
        }

        if (!this._assertNotEnded()) {
            return;
        }

        const isRemoteVideoActive
            = newVideoSenders === 'both'
                || (newVideoSenders === 'initiator' && this.isInitiator)
                || (newVideoSenders === 'responder' && !this.isInitiator);

        if (isRemoteVideoActive !== this._remoteSendReceiveVideoActive) {
            logger.debug(`${this} new remote video active: ${isRemoteVideoActive}`);
            this._remoteSendReceiveVideoActive = isRemoteVideoActive;

            this.peerconnection
                .setVideoTransferActive(this._localSendReceiveVideoActive && this._remoteSendReceiveVideoActive);
        }
    }

    /**
     * Handles the termination of the session.
     *
     * @param {string} reasonCondition - The XMPP Jingle reason condition.
     * @param {string} reasonText - The XMPP Jingle reason text.
     * @returns {void}
     */
    public onTerminated(reasonCondition: string, reasonText: string) {
        // Do something with reason and reasonCondition when we start to care
        // this.reasonCondition = reasonCondition;
        // this.reasonText = reasonText;
        logger.info(`${this} Session terminated`, reasonCondition, reasonText);

        this._xmppListeners.forEach(removeListener => removeListener());
        this._xmppListeners = [];

        if (this._removeSenderVideoConstraintsChangeListener) {
            this._removeSenderVideoConstraintsChangeListener();
        }

        if (FeatureFlags.isSsrcRewritingSupported() && this.peerconnection) {
            this.peerconnection.getRemoteTracks().forEach(track => {
                this.room.eventEmitter.emit(JitsiConferenceEvents.TRACK_REMOVED, track);
            });
        }

        // P2P media moves to the bridge right away, and Jicofo ends the bridge session of a participant left alone
        // as expired, so only the end of any other bridge session interrupts the media.
        !this.isP2P && reasonCondition !== JingleReasonCondition.EXPIRED && this._mediaConnectivityMonitor?.onSessionEnded();

        this.close();
    }

    /**
     * Processes the source map message received from the bridge and creates a new remote track for newly signaled
     * SSRCs or updates the source-name and owner on the remote track for an existing SSRC.
     *
     * @param {Object} message - The source map message.
     * @param {string} mediaType - The media type, 'audio' or 'video'.
     * @returns {void}
     */
    public processSourceMap(message: any, mediaType: MediaType): void {
        if (!FeatureFlags.isSsrcRewritingSupported()) {
            return;
        }

        if (mediaType === MediaType.AUDIO && this.options.startSilent) {

            return;
        }

        const newSsrcs = [];

        for (const src of message.mappedSources) {
            const { kind, owner, source, ssrc } = src;

            // Recorded before the track is created so its mute state never depends on the source name.
            isSyntheticSourceKind(kind) && this._signalingLayer.setSyntheticSourceKind(source, kind);
            const isNewSsrc = this.peerconnection.addRemoteSsrc(ssrc);

            if (isNewSsrc) {
                newSsrcs.push(src);
                logger.debug(`New SSRC signaled ${ssrc}: owner=${owner}, source-name=${source}`);

                // Check if there is an old mapping for the given source and clear the owner on the associated track.
                const oldSsrc = this.peerconnection.remoteSources.get(source);

                if (oldSsrc) {
                    this._signalingLayer.removeSSRCOwners([ oldSsrc ]);
                    const track = this.peerconnection.getTrackBySSRC(oldSsrc);

                    if (track) {
                        this.room.eventEmitter.emit(JitsiTrackEvents.TRACK_OWNER_SET, track);
                    }
                }
            } else {
                // The bridge's source map only carries remote SSRCs.
                const track = this.peerconnection.getTrackBySSRC(ssrc) as Nullable<JitsiRemoteTrack>;

                if (!track || (track.getParticipantId() === owner && track.getSourceName() === source)) {
                    !track && logger.warn(`Remote track for SSRC=${ssrc} hasn't been created yet,`
                        + 'not processing the source map');
                    continue; // eslint-disable-line no-continue
                }
                logger.debug(`Existing SSRC re-mapped ${ssrc}: new owner=${owner}, source-name=${source}`);

                this._signalingLayer.setSSRCOwner(ssrc, owner, source);
                const oldSourceName = track.getSourceName();
                const sourceInfo = this.peerconnection.getRemoteSourceInfoBySourceName(oldSourceName);

                // Update the SSRC map on the peerconnection.
                if (sourceInfo) {
                    this.peerconnection.updateRemoteSources(new Map([ [ oldSourceName, sourceInfo ] ]), false);
                    this.peerconnection.updateRemoteSources(new Map([ [ source, sourceInfo ] ]), true /* isAdd */);
                }

                // Update the muted state and the video type on the track since the presence for this track could have
                // been received before the updated source map is received on the bridge channel.
                // A synthetic source has no presence of its own and is always unmuted, as when its track is created.
                const mediaInfo: Optional<IPeerMediaInfo> = this._signalingLayer.isSyntheticSource(source)
                    ? { muted: false }
                    : this._signalingLayer.getPeerMediaInfo(owner, mediaType, source);
                const muted = mediaInfo?.muted;
                const videoType = mediaInfo?.videoType;

                this.room.eventEmitter.emit(JitsiTrackEvents.TRACK_OWNER_SET, track, owner, source, videoType);

                // Set on the track directly: a lookup by source name can find another track that still has the name
                // when one source map swaps sources between tracks.
                typeof muted !== 'undefined' && track.setMute(muted);
            }
        }

        // Add the new SSRCs to the remote description by generating a source message.
        if (newSsrcs.length) {
            let node = $build('content', {
                name: mediaType,
                xmlns: 'urn:xmpp:jingle:1'
            }).c('description', {
                media: mediaType,
                xmlns: XEP.RTP_MEDIA
            });

            for (const src of newSsrcs) {
                const { rtx, ssrc, source } = src;
                let msid;

                if (mediaType === MediaType.VIDEO) {
                    const idx = ++this.numRemoteVideoSources;

                    msid = `remote-video-${idx} remote-video-${idx}`;

                    if (rtx !== '-1') {
                        _addSourceElement(node, src, rtx, msid);
                        node.c('ssrc-group', {
                            semantics: SSRC_GROUP_SEMANTICS.FID,
                            xmlns: XEP.SOURCE_ATTRIBUTES
                        })
                            .c('source', {
                                ssrc,
                                xmlns: XEP.SOURCE_ATTRIBUTES
                            })
                            .up()
                            .c('source', {
                                ssrc: rtx,
                                xmlns: XEP.SOURCE_ATTRIBUTES
                            })
                            .up()
                            .up();
                    }
                } else {
                    const idx = ++this.numRemoteAudioSources;

                    msid = `remote-audio-${idx} remote-audio-${idx}`;
                }
                _addSourceElement(node, src, ssrc, msid);
                this.peerconnection.remoteSources.set(source, ssrc);
            }
            node = node.up();
            this._addOrRemoveRemoteStream(true /* add */, node.node);
        }
    }

    /**
     * Handles a Jingle source-remove message for this Jingle session.
     *
     * @param {Array<Element>} contents - An array of content elements from the source-remove message.
     * @returns {void}
     */
    public removeRemoteStream(elem: Element[]): void {
        this._addOrRemoveRemoteStream(false /* remove */, elem);
    }

    /**
     * Handles the deletion of SSRCs associated with a remote user from the remote description when the user leaves.
     *
     * @param {string} id Endpoint id of the participant that has left the call.
     * @returns {void}
     */
    public removeRemoteStreamsOnLeave(id: string): void {
        const workFunction = finishCallback => {
            const removeSsrcInfo = this.peerconnection.getRemoteSourceInfoByParticipant(id);

            if (removeSsrcInfo.size) {
                logger.debug(`${this} Removing SSRCs for user ${id}, sources=${Array.from(removeSsrcInfo.keys())}`);
                const newRemoteSdp = new SDP(this.peerconnection.remoteDescription.sdp, this.isP2P);

                newRemoteSdp.updateRemoteSources(removeSsrcInfo, false /* isAdd */);
                this.peerconnection.updateRemoteSources(removeSsrcInfo, false /* isAdd */);

                this._renegotiate(newRemoteSdp.raw)
                    .then(() => finishCallback(), error => finishCallback(error));
            } else {
                finishCallback();
            }
        };

        logger.debug(`${this} Queued removeRemoteStreamsOnLeave task for participant ${id}`);

        this.modificationQueue.push(
            workFunction,
            error => {
                if (error) {
                    logger.error(`${this} removeRemoteStreamsOnLeave error:`, error);
                } else {
                    logger.info(`${this} removeRemoteStreamsOnLeave done!`);
                }
            });
    }

    /**
     * Removes local track from the peerconnection as part of the mute operation.
     *
     * @param {JitsiLocalTrack} track the local track to be removed.
     * @return {Promise} a promise which will be resolved once the local track is removed from this session or rejected
     * with a <tt>string</tt> that the describes the error if anything goes wrong.
     */
    public removeTrackFromPc(track: JitsiLocalTrack): Promise<void> {
        return this._addRemoveTrack(true /* remove */, track);
    }

    /**
     * Replaces <tt>oldTrack</tt> with <tt>newTrack</tt> and performs a single offer/answer cycle (if needed) after
     * both operations are done.
     * <tt>oldTrack</tt> or <tt>newTrack</tt> can be null; replacing a valid <tt>oldTrack</tt> with a null
     * <tt>newTrack</tt> effectively just removes <tt>oldTrack</tt>.
     *
     * @param {Nullable<JitsiLocalTrack>} oldTrack the current track in use to be replaced.
     * @param {Nullable<JitsiLocalTrack>} newTrack the new track to use.
     * @returns {Promise} which resolves once the replacement is complete with no arguments or rejects with an error.
     */
    public replaceTrack(oldTrack: Nullable<JitsiLocalTrack>, newTrack: Nullable<JitsiLocalTrack>): Promise<void> {
        const workFunction = finishedCallback => {
            logger.debug(`${this} replaceTrack worker started. oldTrack = ${oldTrack}, newTrack = ${newTrack}`);

            this.peerconnection.replaceTrack(oldTrack, newTrack)
                .then(shouldRenegotiate => {
                    let promise = Promise.resolve();

                    logger.debug(`${this} TPC.replaceTrack finished. shouldRenegotiate = ${
                        shouldRenegotiate}, JingleSessionState = ${this.state}`);

                    if (shouldRenegotiate && (oldTrack || newTrack) && this.state === JingleSessionState.ACTIVE) {
                        promise = this._renegotiate();
                    }

                    return promise.then(() => {
                        // Set the source name of the new track.
                        if (oldTrack && newTrack && oldTrack.isVideoTrack()) {
                            newTrack.setSourceName(oldTrack.getSourceName());
                        }
                    });
                })
                .then(() => finishedCallback(), error => finishedCallback(error));
        };

        return new Promise((resolve, reject) => {
            logger.debug(`${this} Queued replaceTrack task. Old track = ${oldTrack}, new track = ${newTrack}`);

            this.modificationQueue.push(
                workFunction,
                error => {
                    if (error) {
                        if (error instanceof ClearedQueueError) {
                            // The session might have been terminated before the task was executed, making it obsolete.
                            logger.debug('Replace track aborted: session terminated');
                            resolve();

                            return;
                        }
                        logger.error(`${this} Replace track error:`, error);
                        reject(error);
                    } else {
                        logger.info(`${this}  Replace track done!`);
                        resolve();
                    }
                });
        });
    }

    /**
     * Sets the answer received from the remote peer as the remote description.
     *
     * @param {Element} jingleAnswer - The jingle answer element.
     * @returns {Promise<void>} that resolves when the answer is set as the remote description, rejected otherwise.
     */
    public async setAnswer(jingleAnswer: Element): Promise<void> {
        if (!this.isInitiator) {
            throw new Error('Trying to set an answer on the responder session');
        }
        logger.debug(`${this} Executing setAnswer task`);

        const newRemoteSdp = this._processNewJingleOfferIq(jingleAnswer);
        const oldLocalSdp = new SDP(this.peerconnection.localDescription.sdp);
        const remoteDescription = {
            sdp: newRemoteSdp.raw,
            type: 'answer'
        } as RTCSessionDescription;

        try {
            await this.peerconnection.setRemoteDescription(remoteDescription);
            if (this.state === JingleSessionState.PENDING) {
                this.state = JingleSessionState.ACTIVE;

                // Start processing tasks on the modification queue.
                logger.debug(`${this} Resuming the modification queue after session is established!`);
                this.modificationQueue.resume();
                const newLocalSdp = new SDP(this.peerconnection.localDescription.sdp);

                this._sendContentModify();
                this.notifyMySSRCUpdate(oldLocalSdp, newLocalSdp);
            }
            logger.debug(`${this} setAnswer task done`);
        } catch (error) {
            logger.error(`${this} setAnswer task failed: ${error}`);
            throw error;
        }
    }

    /**
     * Resumes or suspends media transfer over the underlying peer connection.
     *
     * @param {boolean} active - <tt>true</tt> to enable media transfer or <tt>false</tt> to suspend media transmission.
     * @returns {Promise<void>}
     */
    public setMediaTransferActive(active: boolean): Promise<void> {
        const changed = this.peerconnection.audioTransferActive !== active
            || this.peerconnection.videoTransferActive !== active;

        if (!changed) {
            return Promise.resolve();
        }

        const previousAudioActive = this.peerconnection.audioTransferActive;
        const previousVideoActive = this.peerconnection.videoTransferActive;

        // Recorded before the asynchronous work rather than after it, so that a call arriving while a previous one
        // is still in flight compares against the state being moved to. Recording it afterwards let a suspend
        // followed immediately by a resume look like a no-op to the resume, which then returned without doing
        // anything and left the senders suspended once the suspend finally settled.
        this.peerconnection.audioTransferActive = active;
        this.peerconnection.videoTransferActive = active;

        return this.peerconnection.setMediaTransferActive(active)
            .catch(error => {
                // Put the recorded state back so that a change which did not take stays retryable, unless a newer
                // request has since moved it somewhere else, in which case that request owns it.
                if (this.peerconnection.audioTransferActive === active
                        && this.peerconnection.videoTransferActive === active) {
                    this.peerconnection.audioTransferActive = previousAudioActive;
                    this.peerconnection.videoTransferActive = previousVideoActive;
                }

                throw error;
            })
            .then(async () => {
                // Reconfigure the audio and video tracks so that only the correct encodings are active.
                const promises = [];

                promises.push(this.peerconnection.configureVideoSenderEncodings());
                promises.push(this.peerconnection.configureAudioSenderEncodings());
                await Promise.allSettled(promises);
            });
    }

    /**
     * Resumes or suspends video media transfer over the p2p peer connection.
     *
     * @param {boolean} videoActive <tt>true</tt> to enable video media transfer or <tt>false</tt> to suspend video
     * media transmission.
     * @return {Promise} a <tt>Promise</tt> which will resolve once the operation is done. It will be rejected with
     * an error description as a string in case anything goes wrong.
     */
    public setP2pVideoTransferActive(videoActive: boolean): Promise<void> {
        if (!this.peerconnection) {
            return Promise.reject('Can not modify video transfer active state,'
                    + ' before "initialize" is called');
        }

        if (this._localSendReceiveVideoActive !== videoActive) {
            this._localSendReceiveVideoActive = videoActive;
            if (this.isP2P && this.state === JingleSessionState.ACTIVE) {
                this._sendContentModify();
            }

            return this.peerconnection
                .setVideoTransferActive(this._localSendReceiveVideoActive && this._remoteSendReceiveVideoActive);
        }

        return Promise.resolve();
    }

    /**
     * Adjust the preference for max video frame height that the local party is willing to receive. Signals
     * the remote p2p peer.
     *
     * @param {Map<string, number>} sourceReceiverConstraints - The receiver constraints per source.
     * @returns {void}
     */
    public setReceiverVideoConstraint(sourceReceiverConstraints: Map<string, number>): void {
        logger.info(`${this} setReceiverVideoConstraint - constraints: ${
            JSON.stringify(Object.fromEntries(sourceReceiverConstraints ?? []))}`);

        // While the session is active every change has been sent, so an unchanged map is what the peer already has.
        // Do not send it again: a burst of these IQs can trip the server's rate limit and drop the connection.
        const unchanged = isEqual(this._sourceReceiverConstraints, sourceReceiverConstraints);

        this._sourceReceiverConstraints = sourceReceiverConstraints;

        if (this.isP2P && !unchanged) {
            // Tell the remote peer about our receive constraint. If Jingle session is not yet active the state will
            // be synced after offer/answer.
            if (this.state === JingleSessionState.ACTIVE) {
                this._sendContentModify();
            }
        }
    }

    /**
     * Sets the resolution constraint on the local video tracks.
     *
     * @param {number} maxFrameHeight - The user preferred max frame height.
     * @param {string} sourceName - The source name of the track.
     * @returns {Promise} promise that will be resolved when the operation is
     * successful and rejected otherwise.
     */
    public setSenderVideoConstraint(maxFrameHeight: number, sourceName: Nullable<string> = null): Promise<void> {
        if (this._assertNotEnded()) {
            logger.info(`${this} setSenderVideoConstraint: ${maxFrameHeight}, sourceName: ${sourceName}`);

            const jitsiLocalTrack = sourceName
                ? this.rtc.getLocalVideoTracks().find(track => track.getSourceName() === sourceName)
                : this.rtc.getLocalVideoTrack();

            return this.peerconnection.setSenderVideoConstraints(maxFrameHeight, jitsiLocalTrack);
        }

        return Promise.resolve();
    }

    /**
     * Updates the codecs on the peerconnection and initiates a renegotiation (if needed) for the
     * new codec config to take effect.
     *
     * @param {Array<CodecMimeType>} codecList - Preferred codecs for video.
     * @param {CodecMimeType} screenshareCodec - The preferred screenshare codec.
     * @returns {void}
     */
    public setVideoCodecs(codecList: CodecMimeType[], screenshareCodec: Optional<CodecMimeType>): void {
        if (this._assertNotEnded()) {
            const updated = this.peerconnection.setVideoCodecs(codecList, screenshareCodec);

            if (updated) {
                this.eventEmitter.emit(MediaSessionEvents.VIDEO_CODEC_CHANGED);
            }

            // Browser throws an error when H.264 is set on the encodings. Therefore, munge the SDP when H.264 needs to
            // be selected.
            // TODO: Remove this check when the above issue is fixed.
            if (this.usesCodecSelectionAPI && codecList[0] !== CodecMimeType.H264) {
                return;
            }

            // Skip renegotiation when the selected codec order matches with that of the remote SDP.
            const currentCodecOrder = this.peerconnection.getConfiguredVideoCodecs();

            if (codecList.every((val, index) => val === currentCodecOrder[index])) {
                return;
            }

            this.eventEmitter.emit(MediaSessionEvents.VIDEO_CODEC_CHANGED);
            Statistics.sendAnalytics(
                AnalyticsEvents.VIDEO_CODEC_CHANGED,
                {
                    value: codecList[0],
                    videoType: VideoType.CAMERA
                });

            logger.info(`${this} setVideoCodecs: codecList=${codecList}, screenshareCodec=${screenshareCodec}`);

            // Initiate a renegotiate for the codec setting to take effect.
            const workFunction = async finishedCallback => {
                try {
                    await this._renegotiate();
                    await this.peerconnection.configureVideoSenderEncodings();
                    logger.debug(`${this} setVideoCodecs task is done`);

                    return finishedCallback();
                } catch (error) {
                    logger.error(`${this} setVideoCodecs task failed: ${error}`);

                    return finishedCallback(error);
                }
            };

            logger.debug(`${this} Queued setVideoCodecs task`);

            // Queue and execute
            this.modificationQueue.push(workFunction);
        }
    }

    /**
     * @inheritDoc
     */
    public override terminate(
            success: () => void,
            failure: (error: IJingleError) => void,
            options: ITerminateOptions = {}) {
        if (this.state === JingleSessionState.ENDED) {
            return;
        }

        if (!options || Boolean(options.sendSessionTerminate)) {
            const sessionTerminate
                = $iq({
                    to: this.remoteJid,
                    type: 'set'
                })
                    .c('jingle', {
                        action: 'session-terminate',
                        initiator: this.initiatorJid,
                        sid: this.sid,
                        xmlns: 'urn:xmpp:jingle:1'
                    })
                    .c('reason')
                    .c((options?.reason) || JingleReasonCondition.SUCCESS)
                    .up();

            if (options?.reasonDescription) {
                sessionTerminate
                    .c('text')
                    .t(options.reasonDescription)
                    .up()
                    .up();
            } else {
                sessionTerminate.up();
            }

            this._bridgeSessionId
                && sessionTerminate.c(
                    'bridge-session', {
                        id: this._bridgeSessionId,
                        restart: options && options.requestRestart === true,
                        xmlns: 'http://jitsi.org/protocol/focus'
                    }).up();

            logger.info(`${this} Sending session-terminate`);
            logger.debug(sessionTerminate.tree());

            this.connection.sendIQ(
                sessionTerminate,
                success,
                this.newJingleErrorHandler(failure),
                IQ_TIMEOUT);
        } else {
            logger.info(`${this} Skipped sending session-terminate`);
        }

        // this should result in 'onTerminated' being called by strophe.jingle.js
        this.connection.jingle.terminate(this.sid);
    }

    /**
     * Converts to string with minor summary.
     *
     * @return {string}
     */
    public override toString(): string {
        return `JingleSessionPC[session=${this.isP2P ? 'P2P' : 'JVB'},initiator=${this.isInitiator},sid=${this.sid}]`;
    }
}
