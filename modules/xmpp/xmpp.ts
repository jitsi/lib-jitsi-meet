import { safeJsonParse } from '@jitsi/js-utils/json';
import { getLogger } from '@jitsi/logger';
import { JwtPayload, jwtDecode } from 'jwt-decode';
import { cloneDeep, unescape } from 'lodash-es';
import { $msg, Strophe } from 'strophe.js';

import * as JitsiConnectionErrors from '../../JitsiConnectionErrors';
import * as JitsiConnectionEvents from '../../JitsiConnectionEvents';
import { XMPPEvents } from '../../service/xmpp/XMPPEvents';
import { XEP } from '../../service/xmpp/XMPPExtensioProtocols';
import { isCcfbSupported } from '../RTC/CcfbProbe';
import RTCStats from '../RTCStats/RTCStats';
import { RTCStatsEvents } from '../RTCStats/RTCStatsEvents';
import browser from '../browser';
import { E2EEncryption } from '../e2ee/E2EEncryption';
import FeatureFlags from '../flags/FeatureFlags';
import Statistics from '../statistics/statistics';
import Listenable from '../util/Listenable';
import RandomUtil from '../util/RandomUtil';
import { exists, findAll, findFirst, getAttribute, getText } from '../util/XMLUtils';

import Caps, { parseDiscoInfo } from './Caps';
import ChatRoom from './ChatRoom';
import { IDENTITY_TYPE as FILE_SHARING_IDENTITY_TYPE } from './FileSharing';
import XmppConnection from './XmppConnection';
import Moderator from './moderator';
import './strophe.disco';
import MucConnectionPlugin from './strophe.emuc';
import JingleConnectionPlugin from './strophe.jingle';
import initStropheLogger from './strophe.logger';
import RayoConnectionPlugin from './strophe.rayo';
import initStropheUtil from './strophe.util';

const logger = getLogger('xmpp:Xmpp');

/**
 * Connection options interface
 */
interface ICreateConnectionOptions {
    enableWebsocketResume?: boolean;
    serviceUrl?: string;
    shard?: string;
    token?: string;
    tokenInHeader?: boolean;
    websocketKeepAlive?: number;
    websocketKeepAliveUrl?: string;
    xmppPing?: Record<string, unknown>;
}

/**
 * Credentials interface for connection handler
 */
interface IConnectionCredentials {
    jid?: string;
    password?: string;
    rid?: string;
    sid?: string;
}

/**
 * Room creation options interface
 */
interface IRoomCreationOptions {
    customDomain?: string;
    statsId?: string;
}

/**
 * Connection details for failure reasons
 */
interface IConnectionFailedReasonDetails {
    shard_changed?: boolean;
    suspend_time?: number;
    time_since_last_success?: number;
}

/**
 * Deployment info interface
 */
interface IDeploymentInfo {
    backendRelease?: string;
    region?: string;
    shard?: string;
}

/**
 * Hosts configuration interface
 */
interface IHostsConfig {
    anonymousdomain?: string;
    domain?: string;
    muc?: string;
}

/**
 * Testing configuration interface
 */
interface ITestingConfig {
    enableGracefulReconnect?: boolean;
}

/**
 * P2P configuration interface
 */
interface IP2PConfig {
    iceTransportPolicy?: string;
    stunServers?: Array<{ urls: string; }>;
}

/**
 * XMPP options interface
 */
export interface IXMPPOptions {
    audioTranslation?: {
        enabled?: boolean;
    };
    bosh?: string;
    deploymentInfo?: IDeploymentInfo;
    disableBeforeUnloadHandlers?: boolean;
    disableRtx?: boolean;
    enableCcfb?: boolean;
    enableOpusRed?: boolean;
    enableRemb?: boolean;
    enableTcc?: boolean;
    enableWebsocketResume?: boolean;
    hosts?: IHostsConfig;
    p2p?: IP2PConfig;
    p2pStunServers?: Array<{ urls: string; }>;
    serviceUrl?: string;
    testing?: ITestingConfig;
    tokenInHeader?: boolean;
    websocketKeepAlive?: number;
    websocketKeepAliveUrl?: string;
    xmppPing?: Record<string, unknown>;
}

export interface IFaceLandmarksPayload {
    duration: number;
    faceExpression: string;
    timestamp: number;
}

/**
 * Identity interface for disco info
 */
export interface IIdentity {
    name?: string;
    type: string;
}

/**
 * Breakout rooms features interface
 */
interface IBreakoutRoomsFeatures {
    rename?: boolean;
}

/**
 * JSON message interface
 */
interface IJsonMessage {
    [key: string]: unknown;
    users?: unknown;
}

/**
 * The feature that the lobby component advertises when the room requires a display name to join.
 */
const LOBBY_DISPLAY_NAME_REQUIRED_FEATURE = 'http://jitsi.org/protocol/lobbyrooms#displayname_required';

/**
 * The feature that the breakout rooms component advertises when breakout rooms can be renamed.
 */
const BREAKOUT_ROOMS_RENAME_FEATURE = 'http://jitsi.org/protocol/breakout_rooms#rename';

/**
 * The namespace of the element in the jiconop message that carries the server features, apart from the disco#info
 * query that also carries the features of the room in the connection URL.
 */
const SERVER_FEATURES_NS = 'http://jitsi.org/protocol/server-features';

/**
 * Only the features of the Jitsi Prosody modules are reported as server features, the same on both paths: jiconop
 * sends only those.
 */
const JITSI_FEATURE_PREFIX = 'http://jitsi.org/protocol/';

/**
* Regex to extract exact error message on jwt error.
*/
const FAILURE_REGEX = /<failure.*><not-allowed\/><text>(.*)<\/text><\/failure>/gi;

/**
 * Creates XMPP connection.
 *
 * @param {Object} options
 * @param {string} [options.token] - JWT token used for authentication(JWT authentication module must be enabled in
 * Prosody).
 * @param {boolean} [options.tokenInHeader] - See {@link XMPP} constructor.
 * @param {string} options.serviceUrl - The service URL for XMPP connection.
 * @param {string} options.shard - The shard where XMPP connection initially landed.
 * @param {string} options.enableWebsocketResume - True to enable stream resumption.
 * @param {number} [options.websocketKeepAlive] - See {@link XmppConnection} constructor.
 * @param {number} [options.websocketKeepAliveUrl] - See {@link XmppConnection} constructor.
 * @param {Object} [options.xmppPing] - See {@link XmppConnection} constructor.
 * @returns {XmppConnection}
 */
function createConnection({
    enableWebsocketResume,
    serviceUrl = '/http-bind',
    shard,
    token,
    tokenInHeader,
    websocketKeepAlive,
    websocketKeepAliveUrl,
    xmppPing }: ICreateConnectionOptions): XmppConnection {

    // Append token as URL param
    if (token && !tokenInHeader) {
        // eslint-disable-next-line no-param-reassign
        serviceUrl += `${serviceUrl.indexOf('?') === -1 ? '?' : '&'}token=${token}`;
    }

    return new XmppConnection({
        enableWebsocketResume,
        serviceUrl,
        shard,
        tokenForHeader: tokenInHeader ? token : undefined,
        websocketKeepAlive,
        websocketKeepAliveUrl,
        xmppPing
    });
}

/**
 * Initializes Strophe plugins that need to work with Strophe.Connection directly rather than the lib-jitsi-meet's
 * {@link XmppConnection} wrapper.
 *
 * @returns {void}
 */
function initStropheNativePlugins(): void {
    initStropheUtil();
    initStropheLogger();
}

// FIXME: remove once we have a default config template. -saghul
/**
 * A list of ice servers to use by default for P2P.
 */
export const DEFAULT_STUN_SERVERS: Array<{ urls: string; }> = [
    { urls: 'stun:meet-jit-si-turnrelay.jitsi.net:443' }
];

/**
 * The name of the field used to recognize a chat message as carrying a JSON
 * payload from another endpoint.
 * If the json-message of a chat message contains a valid JSON object, and
 * the JSON has this key, then it is a valid json-message to be sent.
 */
export const JITSI_MEET_MUC_TYPE: string = 'type';

/**
 * The feature used by jigasi participants.
 * @type {string}
 */
export const FEATURE_JIGASI: string = 'http://jitsi.org/protocol/jigasi';

/**
 * The feature used by jibri participants.
 * @type {string}
 */
export const FEATURE_JIBRI: string = 'http://jitsi.org/protocol/jibri';

/**
 * The feature used by jigasi transcriber participants.
 * @type {string}
 */
export const FEATURE_TRANSCRIBER: string = 'http://jitsi.org/protocol/transcriber';

/**
 * The feature used to mark support for receiving AI audio translation.
 * @type {string}
 */
export const FEATURE_AUDIO_TRANSLATION: string = 'http://jitsi.org/protocol/audio-translation';

/**
 * The feature used by the lib to mark support for e2ee. We use the feature by putting it in the presence
 * to avoid additional signaling (disco-info).
 * @type {string}
 */
export const FEATURE_E2EE: string = 'https://jitsi.org/meet/e2ee';

/**
 * @internal
 */
export default class XMPP extends Listenable {
    private _anonymousConnectionFailed: Optional<boolean>;
    private _components: string[];
    private _disconnectInProgress: Optional<Promise<void>> | boolean;
    private _lastErrorMsg: Optional<string>;
    private _preComponentsMsgs: Element[];
    private _serverFeatures: Set<string>;
    private _sysMessageHandler: unknown;
    private _startConnecting: Optional<boolean>;
    private _unloadEventTypes: string[];
    private _unloadHandler: Optional<(ev: Event) => void>;
    private _wasDisconnected: boolean;
    public connection: Nullable<XmppConnection>;
    public connectionTimes: Record<string, number>;
    public options: IXMPPOptions;
    public token: Optional<string>;
    public authenticatedUser: boolean;
    public moderator: Moderator;
    public caps: Caps;
    public sendDiscoInfo: Optional<boolean>;
    public sendDeploymentInfo: Optional<boolean>;
    public connectionFailed: Optional<boolean>;
    public lobbySupported: Optional<boolean>;
    public avModerationComponentAddress: Optional<string>;
    public endConferenceComponentAddress: Optional<string>;
    public speakerStatsComponentAddress: Optional<string>;
    public breakoutRoomsComponentAddress: Optional<string>;
    public breakoutRoomsFeatures: Optional<IBreakoutRoomsFeatures>;
    public fileSharingComponentAddress: Optional<string>;
    public roomMetadataComponentAddress: Optional<string>;
    public pollsComponentAddress: Optional<string>;
    public audioTranslationComponentAddress: Optional<string>;


    /**
     * FIXME describe all options
     * @param {Object} options
     * @param {String} options.serviceUrl - URL passed to the XMPP client which will be used to establish XMPP
     * connection with the server.
     * @param {boolean} options.enableWebsocketResume - Enables XEP-0198 stream management which will make the XMPP
     * module try to resume the session in case the Websocket connection breaks.
     * @param {boolean} [options.tokenInHeader] - True to send the token in a header instead of the query string of the
     * service URL: as a WebSocket subprotocol or, for BOSH, in the Authorization header.
     * @param {number} [options.websocketKeepAlive] - The websocket keep alive interval. See {@link XmppConnection}
     * constructor for more details.
     * @param {number} [options.websocketKeepAliveUrl] - The websocket keep alive url. See {@link XmppConnection}
     * constructor for more details.
     * @param {Object} [options.xmppPing] - The xmpp ping settings.
     * @param {Array<Object>} options.p2pStunServers see {@link JingleConnectionPlugin} for more details.
     * @param token
     */
    constructor(options: IXMPPOptions, token?: string) {
        super();

        if (options.bosh && !options.serviceUrl) {
            throw new Error('The "bosh" option is no longer supported, please use "serviceUrl" instead');
        }

        this.connection = null;
        this._disconnectInProgress = false;
        this.connectionTimes = {};
        this.options = options;
        this.token = token;
        this.authenticatedUser = false;

        if (!this.options.deploymentInfo) {
            this.options.deploymentInfo = {};
        }

        // Cache of components used for certain features.
        this._components = [];

        // We want to track messages that are received before we process the disco-info components
        // re-order of receiving we may drop some messages
        this._preComponentsMsgs = [];

        this._serverFeatures = new Set();

        initStropheNativePlugins();

        const xmppPing = options.xmppPing || {};

        // let's ping the main domain (in case a guest one is used for the connection)
        xmppPing.domain = options.hosts.domain;

        this.connection = createConnection({
            enableWebsocketResume: options.enableWebsocketResume,
            serviceUrl: options.serviceUrl,
            shard: options.deploymentInfo.shard,
            token,
            tokenInHeader: options.tokenInHeader,
            websocketKeepAlive: options.websocketKeepAlive,
            websocketKeepAliveUrl: options.websocketKeepAliveUrl,
            xmppPing
        });

        this.moderator = new Moderator(this);

        // forwards the shard changed event
        this.connection.on(XmppConnection.Events.CONN_SHARD_CHANGED, () => {
            /* eslint-disable camelcase */
            const details: IConnectionFailedReasonDetails = {
                shard_changed: true,
                suspend_time: this.connection.ping.getPingSuspendTime(),
                time_since_last_success: this.connection.getTimeSinceLastSuccess()
            };
            /* eslint-enable camelcase */

            if (this.options.testing?.enableGracefulReconnect) {
                logger.debug('Shard changed, attempting graceful reconnect');
                this.eventEmitter.emit(
                    JitsiConnectionEvents.CONNECTION_FAILED,
                    JitsiConnectionErrors.SHARD_CHANGED_ERROR
                );
            } else {
                logger.error('Shard changed, kicking the user off the conference and forcing reload', JSON.stringify(details));
                this.eventEmitter.emit(
                    JitsiConnectionEvents.CONNECTION_FAILED,
                    JitsiConnectionErrors.OTHER_ERROR,
                    undefined,
                    undefined,
                    details);
            }
        });

        this.connection.on(XmppConnection.Events.CONN_STATUS_CHANGED, status => {
            if (status === XmppConnection.Status.RESUMING) {
                // we will be resuming in a bit let's check the token (if any) for expiration
                if (this.token) {
                    const payload = jwtDecode<JwtPayload>(this.token);

                    if (new Date().getTime() >= payload.exp * 1000) {
                        // we want to cancel the scheduled resume as the token is expired
                        this.connection.cancelResume();

                        // notify that a new token is needed and passed via refreshToken of the connection
                        this.eventEmitter.emit(JitsiConnectionEvents.CONNECTION_TOKEN_EXPIRED);
                    }
                }
            }
        });

        this._initStrophePlugins();

        this.caps = new Caps(this.connection, /* clientNode */ 'https://jitsi.org/jitsi-meet');

        // Initialize features advertised in disco-info
        this.initFeaturesList();

        this.connection.addHandler(this._onPrivateMessage.bind(this), null, 'message', null, null);

        // Setup a disconnect on unload as a way to facilitate API consumers. It
        // sounds like they would want that. A problem for them though may be if
        // they wanted to utilize the connected connection in an unload handler
        // of their own. However, it should be fairly easy for them to do that
        // by registering their unload handler before us.
        // We use pagehide instead of unload, because Chrome no longer fires unload handlers by default (since
        // Chrome 154) and beforeunload is not fired for a removed iframe. Without a graceful disconnect the
        // participant stays in the MUC as a ghost until the stream management session times out.
        const events = `${this.options.disableBeforeUnloadHandlers ? '' : 'beforeunload '}pagehide`;

        this._unloadHandler = (ev: Event) => {
            // type-checking added as disconnect returns Promise<void> | boolean
            const result = this.disconnect(ev);

            if (result instanceof Promise) {
                result.catch(() => {
                    // Ignore errors in order to not break the unload.
                });
            }
        };
        this._unloadEventTypes = events.split(' ');

        for (const event of this._unloadEventTypes) {
            window.addEventListener(event, this._unloadHandler);
        }
    }

    /**
     * Removes the beforeunload/pagehide listeners registered in the constructor. Without this each created connection
     * would leak its listeners on the window object.
     *
     * @returns {void}
     */
    private _removeUnloadHandlers(): void {
        if (!this._unloadHandler) {
            return;
        }

        for (const event of this._unloadEventTypes) {
            window.removeEventListener(event, this._unloadHandler);
        }

        this._unloadHandler = undefined;
    }

    /**
     * Initializes the list of feature advertised through the disco-info
     * mechanism.
     */
    private initFeaturesList(): void {
        // http://xmpp.org/extensions/xep-0167.html#support
        // http://xmpp.org/extensions/xep-0176.html#support
        this.caps.addFeature(XEP.JINGLE);
        this.caps.addFeature(XEP.RTP_MEDIA);
        this.caps.addFeature(XEP.ICE_UDP_TRANSPORT);
        this.caps.addFeature(XEP.DTLS_SRTP);
        this.caps.addFeature(XEP.SCTP_DATA_CHANNEL);
        this.caps.addFeature(XEP.RTP_AUDIO);
        this.caps.addFeature(XEP.RTP_VIDEO);
        this.caps.addFeature('http://jitsi.org/json-encoded-sources');

        if (!(this.options.disableRtx || !browser.supportsRTX())) {
            this.caps.addFeature('urn:ietf:rfc:4588');
        }
        if (this.options.enableOpusRed === true && browser.supportsAudioRed()) {
            this.caps.addFeature('http://jitsi.org/opus-red');
        }

        if (typeof this.options.enableRemb === 'undefined' || this.options.enableRemb) {
            this.caps.addFeature('http://jitsi.org/remb');
        }

        // Disable TCC on Firefox 114 and older versions because of a known issue where BWE is halved on every
        // renegotiation.
        if (!(browser.isFirefox() && browser.isVersionLessThan(115))
            && (typeof this.options.enableTcc === 'undefined' || this.options.enableTcc)) {
            this.caps.addFeature('http://jitsi.org/tcc');
        }

        // RTCP feedback for congestion control (RFC 8888). Whether the browser supports it can only be found out by
        // probing it, which is asynchronous. The feature is published when the probe completes, normally well before
        // a conference is joined; if not, the conference just goes without it.
        if (typeof this.options.enableCcfb === 'undefined' || this.options.enableCcfb) {
            isCcfbSupported().then(supported => {
                if (supported) {
                    logger.info('RTCP feedback for congestion control (RFC 8888) is supported');
                    this.caps.addFeature('http://jitsi.org/ccfb', true);
                }
            });
        }
        if (this.connection.rayo) {
            this.caps.addFeature('urn:xmpp:rayo:client:1');
        }

        if (E2EEncryption.isSupported(this.options)) {
            this.caps.addFeature(FEATURE_E2EE, false, true);
        }

        // Advertise source-name signaling when the endpoint supports it.
        logger.debug('Source-name signaling is enabled');
        this.caps.addFeature('http://jitsi.org/source-name');

        logger.debug('Receiving multiple video streams is enabled');
        this.caps.addFeature('http://jitsi.org/receive-multiple-video-streams');

        // Advertise support for ssrc-rewriting.
        if (FeatureFlags.isSsrcRewritingSupported()) {
            this.caps.addFeature('http://jitsi.org/ssrc-rewriting-1');
        }

        // Advertise support for demuxing forwarded media by the RTP sdes:mid header extension.
        if (FeatureFlags.isRtpMidDemuxSupported()) {
            this.caps.addFeature('http://jitsi.org/rtp-mid-demux');
        }

        // Use "-1" as a version that we can bump later. This should match
        // the version added in moderator.js, this one here is mostly defined
        // for keeping stats, since it is not made available to jocofo at
        // the time of the initial conference-request.
        this.caps.addFeature('http://jitsi.org/visitors-1');

        // Advertise support for startMuted policy through room metadata.
        this.caps.addFeature('http://jitsi.org/start-muted-room-metadata');

        // Advertise that we understand the "jitsi:client-requirements" IQ, which jicofo uses to signal that this
        // client does not advertise capabilities that the deployment requires.
        this.caps.addFeature('http://jitsi.org/client-requirements-1');

        // Advertise AI audio-translation support (opt-in via the audioTranslation connection option).
        if (this.options.audioTranslation?.enabled) {
            this.caps.addFeature(FEATURE_AUDIO_TRANSLATION);
        }
    }


    /**
     * A private message is received, message that is not addressed to the muc.
     * We expect private message coming from plugins component if it is
     * enabled and running.
     *
     * @param {string} msg - The message.
     */
    private _onPrivateMessage(msg: Element): boolean {
        const from = msg.getAttribute('from');

        if (!this._components.includes(from)) {
            this._preComponentsMsgs.push(msg);

            return true;
        }

        // Use *|xmlns to match xmlns attributes across any namespace (CSS Selectors Level 3)
        const jsonMessage = getText(findFirst(msg, ':scope>json-message[*|xmlns="http://jitsi.org/jitmeet"]'));
        const parsedJson = this.tryParseJSONAndVerify(jsonMessage);

        if (!parsedJson || typeof parsedJson !== 'object') {
            return true;
        }

        if (parsedJson[JITSI_MEET_MUC_TYPE] === 'speakerstats' && parsedJson.users) {
            this.eventEmitter.emit(XMPPEvents.SPEAKER_STATS_RECEIVED, parsedJson.users);
        } else if (parsedJson[JITSI_MEET_MUC_TYPE] === 'av_moderation') {
            this.eventEmitter.emit(XMPPEvents.AV_MODERATION_RECEIVED, parsedJson);
        } else if (parsedJson[JITSI_MEET_MUC_TYPE] === 'breakout_rooms') {
            this.eventEmitter.emit(XMPPEvents.BREAKOUT_ROOMS_EVENT, parsedJson);
        } else if (parsedJson[JITSI_MEET_MUC_TYPE] === FILE_SHARING_IDENTITY_TYPE) {
            this.eventEmitter.emit(XMPPEvents.FILE_SHARING_EVENT, parsedJson);
        } else if (parsedJson[JITSI_MEET_MUC_TYPE] === 'room_metadata') {
            this.eventEmitter.emit(XMPPEvents.ROOM_METADATA_EVENT, parsedJson);
        } else if (parsedJson[JITSI_MEET_MUC_TYPE] === 'visitors') {
            this.eventEmitter.emit(XMPPEvents.VISITORS_MESSAGE, parsedJson);
        } else if (parsedJson[JITSI_MEET_MUC_TYPE] === 'polls') {
            this.eventEmitter.emit(XMPPEvents.POLLS_EVENT, parsedJson);
        }

        return true;
    }

    /**
     * Sends deployment info to stats if not sent already.
     * We want to try sending it on failure to connect
     * or when we get a sys message(from jiconop2)
     * or after success or failure of disco-info
     * @param force Whether to force sending without checking anything.
     * @private
     */
    private _maybeSendDeploymentInfoStat(force: boolean = false): void {
        const acceptedStatuses = [
            Strophe.Status.ERROR,
            Strophe.Status.CONNFAIL,
            Strophe.Status.AUTHFAIL,
            Strophe.Status.DISCONNECTED,
            Strophe.Status.CONNTIMEOUT
        ];

        if (!force && !(acceptedStatuses.includes(this.connection.status) && this.sendDeploymentInfo)) {
            return;
        }

        // Log deployment-specific information, if available. Defined outside
        // the application by individual deployments
        const aprops = this.options.deploymentInfo;

        if (Object.keys(aprops ?? {}).length > 0) {
            const logObject = { id: undefined };

            for (const attr in aprops) {
                if (aprops.hasOwnProperty(attr)) {
                    logObject[attr] = aprops[attr];
                }
            }

            // Let's push to analytics any updates that may have come from the backend
            Statistics.analytics.addPermanentProperties({ ...logObject });

            logObject.id = 'deployment_info';
            const entry = JSON.stringify(logObject);

            logger.info(entry);
        }

        this.sendDeploymentInfo = false;

        const { region, shard } = aprops;

        if (region || shard) {
            // avoids sending empty values
            this.eventEmitter.emit(JitsiConnectionEvents.PROPERTIES_UPDATED, cloneDeep({ region, shard }));
        }
    }


    /**
     * Process received identities.
     * @param {Set<String>} identities The identities to process.
     * @param {Set<String>} features The features to process, optional. If missing lobby component will be queried
     * for more features.
     * @private
     */
    private _processDiscoInfoIdentities(identities: Set<IIdentity>, features?: Set<string>): void {
        // check for speakerstats
        identities.forEach(identity => {
            if (identity.type === 'av_moderation') {
                this.avModerationComponentAddress = identity.name;
                this._components.push(this.avModerationComponentAddress);
            }

            if (identity.type === 'end_conference') {
                this.endConferenceComponentAddress = identity.name;
                this._components.push(this.endConferenceComponentAddress);
            }

            if (identity.type === 'audio-translation') {
                this.audioTranslationComponentAddress = identity.name;
                this._components.push(this.audioTranslationComponentAddress);
            }

            if (identity.type === 'speakerstats') {
                this.speakerStatsComponentAddress = identity.name;
                this._components.push(this.speakerStatsComponentAddress);
            }

            if (identity.type === 'lobbyrooms') {
                this.lobbySupported = true;
                const processLobbyFeatures = f => {
                    f.forEach(fr => {
                        if (fr === LOBBY_DISPLAY_NAME_REQUIRED_FEATURE) {
                            this.eventEmitter.emit(JitsiConnectionEvents.DISPLAY_NAME_REQUIRED);
                        }
                    });
                };

                if (features) {
                    processLobbyFeatures(features);
                } else {
                    identity.name && this.caps.getFeaturesAndIdentities(identity.name, identity.type)
                        .then(({ features: f }) => processLobbyFeatures(f))
                        .catch(e => logger.warn('Error getting features from lobby.', e?.message));
                }
            }

            if (identity.type === 'shard') {
                this.options.deploymentInfo.shard = this.connection.shard = identity.name;
            }

            if (identity.type === 'region') {
                // @ts-ignore property 'region' does not exist on 'XmppConnection'
                this.options.deploymentInfo.region = this.connection.region = identity.name;
            }

            if (identity.type === 'release') {
                this.options.deploymentInfo.backendRelease = identity.name;
            }

            if (identity.type === 'breakout_rooms') {
                this.breakoutRoomsComponentAddress = identity.name;
                this._components.push(this.breakoutRoomsComponentAddress);

                const processBreakoutRoomsFeatures = f => {
                    this.breakoutRoomsFeatures = {};

                    f.forEach(fr => {
                        if (fr === BREAKOUT_ROOMS_RENAME_FEATURE) {
                            this.breakoutRoomsFeatures.rename = true;
                        }
                    });
                };

                if (features) {
                    processBreakoutRoomsFeatures(features);
                } else {
                    identity.name && this.caps.getFeaturesAndIdentities(identity.name, identity.type)
                        .then(({ features: f }) => processBreakoutRoomsFeatures(f))
                        .catch(e => logger.warn('Error getting features for breakout rooms.', e?.message));
                }
            }

            if (identity.type === FILE_SHARING_IDENTITY_TYPE) {
                this.fileSharingComponentAddress = identity.name;
                this._components.push(this.fileSharingComponentAddress);
            }

            if (identity.type === 'room_metadata') {
                // we will receive the turn info via metadata
                this.sendDiscoInfo = false;
                this.roomMetadataComponentAddress = identity.name;
                this._components.push(this.roomMetadataComponentAddress);
            }

            if (identity.type === 'visitors') {
                this._components.push(identity.name);
            }

            if (identity.type === 'polls') {
                this.pollsComponentAddress = identity.name;
                this._components.push(this.pollsComponentAddress);
            }
        });

        this._maybeSendDeploymentInfoStat(true);

        if (this._components.length > 0) {
            this._preComponentsMsgs.forEach(this._onPrivateMessage.bind(this));
        }
        this._preComponentsMsgs = [];
    }

    /**
    * Parses a raw failure xmpp xml message received on auth failed.
    *
    * @param {string} msg - The raw failure message from xmpp.
    * @returns {string|null} - The parsed message from the raw xmpp message.
    */
    private _parseConnectionFailedMessage(msg?: string): Nullable<string> {
        if (!msg) {
            return null;
        }

        FAILURE_REGEX.lastIndex = 0;
        const matches = FAILURE_REGEX.exec(msg);

        return matches ? matches[1] : null;
    }

    /**
     *
     * @param jid
     * @param password
     */
    private _connect(jid: string, password?: string): void {
        // connection.connect() starts the connection process.
        //
        // As the connection process proceeds, the user supplied callback will
        // be triggered multiple times with status updates. The callback should
        // take two arguments - the status code and the error condition.
        //
        // The status code will be one of the values in the Strophe.Status
        // constants. The error condition will be one of the conditions defined
        // in RFC 3920 or the condition ‘strophe-parsererror’.
        //
        // The Parameters wait, hold and route are optional and only relevant
        // for BOSH connections. Please see XEP 124 for a more detailed
        // explanation of the optional parameters.
        //
        // Connection status constants for use by the connection handler
        // callback.
        //
        //  Status.ERROR - An error has occurred (websockets specific)
        //  Status.CONNECTING - The connection is currently being made
        //  Status.CONNFAIL - The connection attempt failed
        //  Status.AUTHENTICATING - The connection is authenticating
        //  Status.AUTHFAIL - The authentication attempt failed
        //  Status.CONNECTED - The connection has succeeded
        //  Status.DISCONNECTED - The connection has been terminated
        //  Status.DISCONNECTING - The connection is currently being terminated
        //  Status.ATTACHED - The connection has been attached

        this._resetState();
        this._clearServerFeatures();

        // we want to send this only on the initial connect
        this.sendDiscoInfo = true;
        this.sendDeploymentInfo = true;

        if (this.connection._stropheConn?._addSysHandler) {
            this._sysMessageHandler = this.connection._stropheConn._addSysHandler(
                this._onSystemMessage.bind(this),
                null,
                'message'
            );
        } else {
            logger.warn('Cannot attach strophe system handler, jiconop cannot operate');
        }

        this.connection.connect(
            jid,
            password,
            this.connectionHandler.bind(this, {
                jid,
                password
            }));
    }

    /**
     * Receives system messages during the connect/login process and checks for services or
     * @param msg The received message.
     * @returns {void}
     * @private
     */
    private _onSystemMessage(msg: Element): void {
        // proceed only if the message has any of the expected information
        if (!exists(msg, ':scope>services') && !exists(msg, ':scope>query')) {
            return;
        }

        const { features, identities } = parseDiscoInfo(msg);

        this._addServerFeatures(new Set(
            findAll(msg, ':scope>features')
                .filter(el => getAttribute(el, 'xmlns') === SERVER_FEATURES_NS)
                .flatMap(el => findAll(el, ':scope>feature').map(f => getAttribute(f, 'var')))));
        this._processDiscoInfoIdentities(identities, features);

        if (identities.size > 0 || features.size > 0) {
            this.connection._stropheConn.deleteHandler(this._sysMessageHandler);
            this._sysMessageHandler = null;
        }
    }

    /**
     * The method is supposed to gracefully close the XMPP connection and the main goal is to make sure that the current
     * participant will be removed from the conference XMPP MUC, so that it doesn't leave a "ghost" participant behind.
     *
     * @param {Object} ev - Optionally, the event which triggered the necessity to disconnect from the XMPP server
     * (e.g. beforeunload, pagehide).
     * @private
     * @returns {void}
     */
    private _cleanupXmppConnection(ev: Optional<Event>): void {
        // XXX Strophe is asynchronously sending by default. Unfortunately, that means that there may not be enough time
        // to send an unavailable presence or disconnect at all. Switching Strophe to synchronous sending is not much of
        // an option because it may lead to a noticeable delay in navigating away from the current location. As
        // a compromise, we will try to increase the chances of sending an unavailable presence and/or disconnecting
        // within the short time span that we have upon unloading by invoking flush() on the connection. We flush() once
        // before disconnect() in order to attempt to have its unavailable presence at the top of the send queue. We
        // flush() once more after disconnect() in order to attempt to have its unavailable presence sent as soon as
        // possible.
        !this.connection.isUsingWebSocket && this.connection.flush();

        if (!this.connection.isUsingWebSocket && ev !== null && typeof ev !== 'undefined') {
            const evType = ev.type;

            if (evType === 'beforeunload' || evType === 'pagehide') {
                // XXX Whatever we said above, synchronous sending is the best (known) way to properly disconnect from
                // the XMPP server. Consequently, it may be fine to have the source code and comment it in or out
                // depending on whether we want to run with it for some time.
                this.connection.options.sync = true;

                // This is needed in some browsers where sync xhr sending is disabled by default on unload.
                if (this.connection.sendUnavailableBeacon()) {

                    return;
                }
            }
        }

        this.connection.disconnect();

        this._startConnecting = false;

        if (this.connection.options.sync !== true) {
            this.connection.flush();
        }
    }

    /**
     *
     */
    private _initStrophePlugins(): void {
        const iceConfig = {
            jvb: { iceServers: [ ] },
            p2p: { iceServers: [ ], iceTransportPolicy: undefined }
        };

        const p2pStunServers = (this.options.p2p?.stunServers) || DEFAULT_STUN_SERVERS;

        if (Array.isArray(p2pStunServers)) {
            logger.info('P2P STUN servers: ', p2pStunServers);
            iceConfig.p2p.iceServers = p2pStunServers;
        }

        if (this.options.p2p?.iceTransportPolicy) {
            logger.info('P2P ICE transport policy: ',
                this.options.p2p.iceTransportPolicy);

            iceConfig.p2p.iceTransportPolicy
                = this.options.p2p.iceTransportPolicy;
        }

        this.connection.addConnectionPlugin('emuc', new MucConnectionPlugin(this));
        this.connection.addConnectionPlugin('jingle', new JingleConnectionPlugin(this, this.eventEmitter, iceConfig));
        this.connection.addConnectionPlugin('rayo', new RayoConnectionPlugin());
    }

    /**
     * Returns details about connection failure. Shard change or is it after
     * suspend.
     * @returns { IConnectionFailedReasonDetails} contains details about a connection failure.
     * @private
     */
    private _getConnectionFailedReasonDetails(): IConnectionFailedReasonDetails {
        const details: IConnectionFailedReasonDetails = {};

        // check for moving between shard if information is available
        if (this.options.deploymentInfo?.shard
            && this.connection.lastResponseHeaders) {

            // split headers by line
            const headersArr = this.connection.lastResponseHeaders
                .trim().split(/[\r\n]+/);
            const headers = {};

            headersArr.forEach(line => {
                const parts = line.split(': ');
                const header = parts.shift();
                const value = parts.join(': ');

                headers[header] = value;
            });

            /* eslint-disable camelcase */
            details.shard_changed
                = this.options.deploymentInfo.shard
                    !== headers['x-jitsi-shard'];
            /* eslint-enable camelcase */
        }

        /* eslint-disable camelcase */
        // check for possible suspend
        details.suspend_time = this.connection.ping.getPingSuspendTime();
        details.time_since_last_success = this.connection.getTimeSinceLastSuccess();
        /* eslint-enable camelcase */

        return details;
    }

    /**
     * Adds the 'http://jitsi.org/protocol/' features that the server advertised and emits SERVER_FEATURES_UPDATED
     * when new ones are added.
     *
     * @param {Set<string>} features - The features to add.
     * @private
     * @returns {void}
     */
    private _addServerFeatures(features: Set<string>): void {
        const { size } = this._serverFeatures;

        features.forEach(feature => {
            if (feature?.startsWith(JITSI_FEATURE_PREFIX)) {
                this._serverFeatures.add(feature);
            }
        });

        if (this._serverFeatures.size !== size) {
            this.eventEmitter.emit(JitsiConnectionEvents.SERVER_FEATURES_UPDATED, Array.from(this._serverFeatures));
        }
    }

    /**
     * Forgets the features of the server, before a new connection which can reach another shard. Not done in
     * _resetState, which also runs when the connection is established, after jiconop sent the features.
     *
     * @private
     * @returns {void}
     */
    private _clearServerFeatures(): void {
        const { size } = this._serverFeatures;

        // A new set, so that a disco#info reply to the previous connection doesn't add to it.
        this._serverFeatures = new Set();
        size && this.eventEmitter.emit(JitsiConnectionEvents.SERVER_FEATURES_UPDATED, []);
    }

    /**
     * Resets any state/flag before starting a new connection.
     * @private
     */
    private _resetState(): void {
        this._anonymousConnectionFailed = false;
        this.connectionFailed = false;
        this._lastErrorMsg = undefined;
        this._disconnectInProgress = undefined;
        this._wasDisconnected = false;
    }

    /**
     * Checks whether the server advertised a feature, either in the disco#info of the main domain or in the
     * system message that jiconop sends on connect. Prosody modules advertise their features with the
     * 'jitsi-add-feature' event, so a client can enable an option only when the server supports it. Only the
     * 'http://jitsi.org/protocol/' features are reported.
     *
     * With jiconop the features are known before CONNECTION_ESTABLISHED. Without it they come with the reply to the
     * disco#info query sent once the connection is established, so listen for SERVER_FEATURES_UPDATED rather than
     * check them once on connect. They are cleared when a new connection starts.
     *
     * @param {string} feature - The feature to check, e.g. 'http://jitsi.org/protocol/polls#single_answer'.
     * @returns {boolean}
     */
    public isServerFeatureSupported(feature: string): boolean {
        return this._serverFeatures.has(feature);
    }

    /**
     * Returns all the features the server advertised so far, see isServerFeatureSupported.
     *
     * @returns {string[]}
     */
    public getServerFeatures(): string[] {
        return Array.from(this._serverFeatures);
    }

    /**
     * Returns the current XMPP connection instance.
     */
    public getConnection(): XmppConnection {
        return this.connection;
    }

    /**
     * Receive connection status changes and handles them.
     *
     * @param {Object} credentials
     * @param {string} credentials.jid - The user's XMPP ID passed to the
     * connect method. For example, 'user@xmpp.com'.
     * @param {string} credentials.password - The password passed to the connect
     * method.
     * @param {string} status - One of Strophe's connection status strings.
     * @param {string} [msg] - The connection error message provided by Strophe.
     */
    public connectionHandler(credentials: IConnectionCredentials = {}, status: Strophe.Status, msg?: string): void {
        const now = window.performance.now();
        const statusStr = Strophe.getStatusString(status).toLowerCase();

        this.connectionTimes[statusStr] = now;
        logger.info(`(TIME) Strophe ${statusStr}${msg ? `[${msg}]` : ''}:\t`, now);

        this.eventEmitter.emit(XMPPEvents.CONNECTION_STATUS_CHANGED, credentials, status, msg);
        this._maybeSendDeploymentInfoStat();
        if (status === Strophe.Status.CONNECTED || status === Strophe.Status.ATTACHED) {
            // once connected or attached we no longer need this handle, drop it if it exist
            if (this._sysMessageHandler) {
                this.connection._stropheConn.deleteHandler(this._sysMessageHandler);
                this._sysMessageHandler = null;
            }
            this.sendDiscoInfo && this.connection.jingle.getStunAndTurnCredentials();

            logger.info(`My Jabber ID: ${this.connection.jid}`);

            this._wasDisconnected && RTCStats.sendStatsEntry(RTCStatsEvents.STROPHE_RECONNECTED_EVENT);

            // XmppConnection emits CONNECTED again on reconnect - a good opportunity to clear any "last error" flags
            this._resetState();

            // make sure we will send the info after the features request succeeds or fails
            this.sendDeploymentInfo = false;
            const serverFeatures = this._serverFeatures;

            this.sendDiscoInfo && this.caps.getFeaturesAndIdentities(this.options.hosts.domain, undefined)
                .then(({ features, identities }) => {
                    if (!features.has(Strophe.NS.PING)) {
                        logger.error(`Ping NOT supported by ${
                            this.options.hosts.domain} - please enable ping in your XMPP server config`);
                    }

                    // Skip a late reply to a previous connection.
                    serverFeatures === this._serverFeatures && this._addServerFeatures(features);

                    this._processDiscoInfoIdentities(
                        identities, undefined /* when querying we will query for features */);
                })
                .catch(error => {
                    logger.error('Feature discovery error', error);

                    this._maybeSendDeploymentInfoStat(true);
                });

            // make sure we don't query again
            this.sendDiscoInfo = false;

            if (credentials.password) {
                this.authenticatedUser = true;
            }
            if (this.connection && this.connection.connected
                && Strophe.getResourceFromJid(this.connection.jid)) {
                // .connected is true while connecting?
                // this.connection.send($pres());
                this.eventEmitter.emit(
                    JitsiConnectionEvents.CONNECTION_ESTABLISHED,
                    Strophe.getResourceFromJid(this.connection.jid));
            }
        } else if (status === Strophe.Status.CONNFAIL) {
            if (msg === 'x-strophe-bad-non-anon-jid') {
                this._anonymousConnectionFailed = true;
            } else {
                this.connectionFailed = true;
            }
            this._lastErrorMsg = msg;
            if (msg === 'giving-up') {
                this.eventEmitter.emit(
                    JitsiConnectionEvents.CONNECTION_FAILED,
                    JitsiConnectionErrors.OTHER_ERROR, msg);
            }
        } else if (status === Strophe.Status.ERROR) {
            this._lastErrorMsg = msg;
        } else if (status === Strophe.Status.DISCONNECTED) {
            RTCStats.sendStatsEntry(RTCStatsEvents.STROPHE_DISCONNECTED_EVENT);
            this._wasDisconnected = true;
            // Stop ping interval
            this.connection.ping.stopInterval();
            const wasIntentionalDisconnect = Boolean(this._disconnectInProgress);
            const errMsg = msg || this._lastErrorMsg;

            if (this._anonymousConnectionFailed) {
                // prompt user for username and password
                this.eventEmitter.emit(
                    JitsiConnectionEvents.CONNECTION_FAILED,
                    JitsiConnectionErrors.PASSWORD_REQUIRED);
            } else if (this.connectionFailed) {
                this.eventEmitter.emit(
                    JitsiConnectionEvents.CONNECTION_FAILED,
                    JitsiConnectionErrors.OTHER_ERROR,
                    errMsg,
                    undefined, /* credentials */
                    this._getConnectionFailedReasonDetails());
            } else if (wasIntentionalDisconnect) {
                this.eventEmitter.emit(
                    JitsiConnectionEvents.CONNECTION_DISCONNECTED, errMsg);
            } else {
                // XXX if Strophe drops the connection while not being asked to,
                // it means that most likely some serious error has occurred.
                // One currently known case is when a BOSH request fails for
                // more than 4 times. The connection is dropped without
                // supplying a reason(error message/event) through the API.
                logger.error('XMPP connection dropped!');

                // XXX if the last request error is within 5xx range it means it
                // was a server failure
                const lastErrorStatus = Strophe.getLastErrorStatus();

                if (lastErrorStatus >= 500 && lastErrorStatus < 600) {
                    this.eventEmitter.emit(
                        JitsiConnectionEvents.CONNECTION_FAILED,
                        JitsiConnectionErrors.SERVER_ERROR,
                        errMsg || 'server-error',
                        /* credentials */ undefined,
                        this._getConnectionFailedReasonDetails());
                } else {
                    this.eventEmitter.emit(
                        JitsiConnectionEvents.CONNECTION_FAILED,
                        JitsiConnectionErrors.CONNECTION_DROPPED_ERROR,
                        errMsg || 'connection-dropped-error',
                        /* credentials */ undefined,
                        this._getConnectionFailedReasonDetails());
                }
            }
        } else if (status === Strophe.Status.AUTHFAIL) {
            const lastFailedRawMessage = this.getConnection().getLastFailedMessage();

            // wrong password or username, prompt user
            this.eventEmitter.emit(
                JitsiConnectionEvents.CONNECTION_FAILED,
                JitsiConnectionErrors.PASSWORD_REQUIRED,
                msg || this._parseConnectionFailedMessage(lastFailedRawMessage),
                credentials);

            this.connection.disconnect();
        }
    }

    /**
     * Attach to existing connection. Can be used for optimizations. For
     * example: if the connection is created on the server we can attach to it
     * and start using it.
     *
     * @param options {object} connecting options - rid, sid, jid and password.
     */
    public attach(options: IConnectionCredentials): void {
        this._resetState();
        this._clearServerFeatures();

        // we want to send this only on the initial connect
        this.sendDiscoInfo = true;

        const now = this.connectionTimes.attaching = window.performance.now();

        logger.info('(TIME) Strophe Attaching:\t', now);
        this.connection.attach(options.jid, options.sid,
            (Number.parseInt(options.rid, 10) + 1).toString(),
            this.connectionHandler.bind(this, {
                jid: options.jid,
                password: options.password
            }));
    }

    /**
     *
     * @param jid
     * @param password
     */
    public connect(jid: string, password: string) {
        if (!jid) {
            const { anonymousdomain, domain } = this.options.hosts;
            let configDomain = anonymousdomain || domain;

            // Force authenticated domain if room is appended with '?login=true'
            // or if we're joining with the token

            // FIXME Do not rely on window.location because (1) React Native
            // does not have a window.location by default and (2) here we cannot
            // know for sure that query/search has not be stripped from
            // window.location by the time the following executes.
            const { location } = window;

            if (anonymousdomain) {
                const search = location?.search;

                if ((search && search.indexOf('login=true') !== -1)
                        || this.token) {
                    configDomain = domain;
                }
            }

            // eslint-disable-next-line no-param-reassign
            jid = configDomain || (location?.hostname);
        }

        this._startConnecting = true;

        return this._connect(jid, password);
    }

    /**
     * Joins or creates a muc with the provided jid, created from the passed
     * in room name and muc host and onCreateResource result.
     *
     * @param {string} roomName - The name of the muc to join.
     * @param {Object} options - Configuration for how to join the muc.
     * @param {Function} [onCreateResource] - Callback to invoke when a resource
     * is to be added to the jid.
     * @returns {ChatRoom} Resolves with an instance of a strophe muc.
     */
    public createRoom(roomName: string, options: IRoomCreationOptions, onCreateResource: (jid: string, user: any) => string): ChatRoom {
        // Support passing the domain in a String object as part of the room name.
        const domain = (roomName as { domain?: string; }).domain || options.customDomain;

        // There are cases (when using subdomain) where muc can hold an uppercase part
        let roomjid = `${this.getRoomJid(roomName, domain)}/`;
        const mucNickname = onCreateResource
            ? onCreateResource(this.connection.jid, this.authenticatedUser)
            : RandomUtil.randomHexString(8).toLowerCase();

        logger.info(`JID ${this.connection.jid} using MUC nickname ${mucNickname}`);
        roomjid += mucNickname;

        return this.connection.emuc?.createRoom?.(roomjid, null, options);
    }

    /**
     * Returns the room JID based on the passed room name and domain.
     *
     * @param {string} roomName - The room name.
     * @param {string} domain - The domain.
     * @returns {string} - The room JID.
     */
    public getRoomJid(roomName: string, domain: string): string {
        return `${roomName}@${domain ? domain : this.options.hosts.muc.toLowerCase()}`;
    }

    /**
     * Check if a room with the passed JID is already created.
     *
     * @param {string} roomJid - The JID of the room.
     * @returns {boolean}
     */
    public isRoomCreated(roomName: string, domain: string): boolean {
        return this.connection.emuc?.isRoomCreated?.(this.getRoomJid(roomName, domain)) || false;
    }

    /**
     * Returns the jid of the participant associated with the Strophe connection.
     *
     * @returns {string} The jid of the participant.
     */
    public getJid(): string {
        return this.connection.jid;
    }

    /**
     * Returns the logs from strophe.jingle.
     * @returns {Record<string, unknown>} - The jingle logs.
     */
    public getJingleLog(): Record<string, unknown> {
        const jingle = this.connection.jingle;


        return jingle ? jingle.getLog() : { metadata: {} };
    }

    /**
     * Returns the logs from strophe.
     */
    public getXmppLog(): Nullable<object> {
        return this.connection.logger?.log || null;
    }

    /**
     *
     */
    public dial(...args: [to: string, from: string, roomName: string, roomPass: string, focusMucJid: string]): Promise<void> {
        return this.connection.rayo?.dial(...args);
    }

    /**
     * Pings the server.
     * @param timeout how many ms before a timeout should occur.
     * @returns {Promise} resolved on ping success and reject on an error or
     * a timeout.
     */
    public ping(timeout: number): Promise<void> {
        return new Promise((resolve, reject) => {
            this.connection.ping.ping(this.connection.pingDomain, resolve, reject, timeout);
        });
    }

    /**
     *
     */
    public getSessions(): object {
        return this.connection.jingle.sessions;
    }

    /**
     * Disconnects this from the XMPP server (if this is connected).
     *
     * @param {Object} ev - Optionally, the event which triggered the necessity to
     * disconnect from the XMPP server (e.g. beforeunload, pagehide).
     * @returns {Promise} - Resolves when the disconnect process is finished or rejects with an error.
     */
    public disconnect(ev: Optional<Event> = undefined): Promise<void> | boolean {
        logger.info(`XMPP disconnect triggered by the event=${ev?.type}`);

        // Remove the window unload listeners registered in the constructor so we don't leak them when multiple
        // connections are created over the lifetime of the page.
        this._removeUnloadHandlers();

        if (this._disconnectInProgress) {
            return this._disconnectInProgress;
        } else if (!this.connection || !this._startConnecting) {
            // we have created a connection, but never called connect we still want to resolve on calling disconnect
            // this is visitors use case when using http to send conference request.
            return Promise.resolve();
        }

        this._disconnectInProgress = new Promise(resolve => {
            const disconnectListener = (credentials, status) => {
                if (status === Strophe.Status.DISCONNECTED) {
                    this.eventEmitter.removeListener(XMPPEvents.CONNECTION_STATUS_CHANGED, disconnectListener);
                    resolve();
                }
            };

            this.eventEmitter.on(XMPPEvents.CONNECTION_STATUS_CHANGED, disconnectListener);
        });

        this._cleanupXmppConnection(ev);

        return this._disconnectInProgress;
    }

    /**
     * Notifies speaker stats component if available that we are the new
     * dominant speaker in the conference.
     * @param {String} roomJid - The room jid where the speaker event occurred.
     * @param {boolean} silence - Whether the dominant speaker is silent or not.
     */
    public sendDominantSpeakerEvent(roomJid: string, silence: boolean): void {
        // no speaker stats component advertised
        if (!this.speakerStatsComponentAddress || !roomJid) {
            return;
        }

        const msg = $msg({ to: this.speakerStatsComponentAddress });

        msg.c('speakerstats', {
            room: roomJid,
            silence,
            xmlns: 'http://jitsi.org/jitmeet'
        }).up();

        this.connection.send(msg);
    }

    /**
     * Sends face landmarks to speaker stats component.
     * @param {String} roomJid - The room jid where the speaker event occurred.
     * @param {Object} payload - The expression to be sent to the speaker stats.
     */
    public sendFaceLandmarksEvent(roomJid: string, payload: IFaceLandmarksPayload): void {
        // no speaker stats component advertised
        if (!this.speakerStatsComponentAddress || !roomJid) {
            return;
        }

        const msg = $msg({ to: this.speakerStatsComponentAddress });

        msg.c('faceLandmarks', {
            duration: payload.duration,
            faceExpression: payload.faceExpression,
            room: roomJid,
            timestamp: payload.timestamp,
            xmlns: 'http://jitsi.org/jitmeet'
        }).up();

        this.connection.send(msg);
    }

    /**
     * Check if the given argument is a valid JSON ENDPOINT_MESSAGE string by
     * parsing it and checking if it has a field called 'type'.
     *
     * @param {string} jsonString check if this string is a valid json string
     * and contains the special structure.
     * @returns {boolean, object} if given object is a valid JSON string, return
     * the json object. Otherwise, returns false.
     */
    public tryParseJSONAndVerify(jsonString: string): boolean | IJsonMessage {
        // ignore empty strings, like message errors
        if (!jsonString) {
            return false;
        }

        try {
            // Note: we use `unescape` to also convert HTML entities to UTF-8 since
            // Jigasi seems to encode them like that in some circumstances.
            const json = safeJsonParse(unescape(jsonString));

            // Handle non-exception-throwing cases:
            // Neither JSON.parse(false) or JSON.parse(1234) throw errors,
            // hence the type-checking,
            // but... JSON.parse(null) returns null, and
            // typeof null === "object",
            // so we must check for that, too.
            // Thankfully, null is falsey, so this suffices:
            if (json && typeof json === 'object') {
                const type = json[JITSI_MEET_MUC_TYPE];

                if (typeof type !== 'undefined') {
                    return json;
                }

                logger.debug('parsing valid json but does not have correct '
                    + 'structure', 'topic: ', type);
            }
        } catch (e) {
            logger.error(`Error parsing json ${jsonString}`, e);

            return false;
        }

        return false;
    }

    /**
     * This method allows renewal of the tokens if they are expiring.
     * @param token - The new token.
     */
    refreshToken(token: string): Promise<void> {
        this.token = token;

        let serviceUrl = this.options.serviceUrl;

        if (this.options.tokenInHeader) {
            return this.connection.refreshToken(serviceUrl, token);
        }

        serviceUrl += `${serviceUrl.indexOf('?') === -1 ? '?' : '&'}token=${token}`;

        return this.connection.refreshToken(serviceUrl);
    }
}
