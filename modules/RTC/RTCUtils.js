import { getLogger } from '@jitsi/logger';
import { cloneDeep } from 'lodash-es';
import 'webrtc-adapter';

import JitsiTrackError from '../../JitsiTrackError';
import * as JitsiTrackErrors from '../../JitsiTrackErrors';
import { CameraFacingMode } from '../../service/RTC/CameraFacingMode';
import { MediaPermissionState, PermissionDenialReason } from '../../service/RTC/MediaPermission';
import { RTCEvents } from '../../service/RTC/RTCEvents';
import Resolutions from '../../service/RTC/Resolutions';
import { VideoType } from '../../service/RTC/VideoType';
import { AnalyticsEvents } from '../../service/statistics/AnalyticsEvents';
import RTCStats from '../RTCStats/RTCStats';
import { RTCStatsEvents } from '../RTCStats/RTCStatsEvents';
import browser from '../browser';
import Statistics from '../statistics/statistics';
import Listenable from '../util/Listenable';
import { isValidNumber } from '../util/MathUtil';

import audioOutputManager, { isAudioOutputManagerEnabled } from './AudioOutputManager';
import screenObtainer from './ScreenObtainer';

const logger = getLogger('rtc:RTCUtils');

const AVAILABLE_DEVICES_POLL_INTERVAL_TIME = 3000; // ms

/**
 * How long to wait (in ms) for the Permissions API or the device list when deciding why getUserMedia failed.
 */
const DENIAL_CHECK_TIMEOUT = 1000;

/**
 * The names of the devices in the Permissions API and in the permissions policy.
 */
const PERMISSION_NAMES = {
    audio: 'microphone',
    video: 'camera'
};

/**
 * A permission denial faster than this (in ms) can't have been answered by a person at the browser's prompt.
 */
const PROMPT_ANSWER_MIN_TIME = 300;

/**
 * Default MediaStreamConstraints to use for calls to getUserMedia.
 *
 * @private
 */
const DEFAULT_CONSTRAINTS = {
    video: {
        frameRate: {
            max: 30,
            min: 15
        },
        height: {
            ideal: 720,
            max: 720,
            min: 180
        },
        width: {
            ideal: 1280,
            max: 1280,
            min: 320
        }
    }
};

// Chromium enumerates the default output as 'default'; the Audio Output Devices API itself uses '' for it.
let audioOutputDeviceId = 'default'; // default device
const isDefaultAudioOutput = deviceId => !deviceId || deviceId === 'default';

// Disables all audio processing
let disableAP = false;

// Disables Acoustic Echo Cancellation
let disableAEC = false;

// Disables Noise Suppression
let disableNS = false;

// Disables Automatic Gain Control
let disableAGC = false;

// Enables stereo.
let stereo = null;

/**
 * Tells whether a rejected setSinkId probe means that the browser can't change the audio output device. Safari
 * rejects a call that is not made from a user gesture with NotAllowedError, but a call made from one still works.
 * Other browsers use NotAllowedError when the permission is denied, so there it still disables the change.
 *
 * @param {Error} error - The error the probe was rejected with.
 * @param {boolean} webKitBased - Whether the browser is WebKit based (Safari).
 * @returns {boolean} - True when audio output device change should be disabled for the session.
 */
export function isSinkIdUnavailable(error, webKitBased = browser.isWebKitBased()) {
    return !(webKitBased && error?.name === 'NotAllowedError');
}

const featureDetectionAudioEl = document.createElement('audio');
let isAudioOutputDeviceChangeAvailable = typeof featureDetectionAudioEl.setSinkId !== 'undefined';

// The presence of the setSinkId symbol does not imply a working implementation. Probe the API once against the system
// default sink ('') and downgrade the availability flag if the probe rejects, so the rest of the code stops trying
// to call setSinkId for the duration of the session.
if (isAudioOutputDeviceChangeAvailable) {
    featureDetectionAudioEl.setSinkId('')
        .catch(error => {
            if (!isSinkIdUnavailable(error)) {
                return;
            }
            isAudioOutputDeviceChangeAvailable = false;
            logger.info(
                `setSinkId probe rejected (${error?.name}); audio output device change disabled for this session`);
        });
}

let availableDevices = [];
let availableDevicesPollTimer;

/**
 * An empty function.
 */
function emptyFuncton() {
    // no-op
}

/**
 * Creates a constraints object to be passed into a call to getUserMedia.
 *
 * @param {Array} um - An array of user media types to get. The accepted types are "video", "audio", and "desktop."
 * @param {Object} options - Various values to be added to the constraints.
 * @param {string} options.cameraDeviceId - The device id for the video capture device to get video from.
 * @param {Object} options.constraints - Default constraints object to use as a base for the returned constraints.
 * @param {Object} options.desktopStream - The desktop source id from which to capture a desktop sharing video.
 * @param {string} options.facingMode - Which direction the camera is pointing to (applicable on mobile)
 * @param {string} options.micDeviceId - The device id for the audio capture device to get audio from.
 * @private
 * @returns {Object}
 */
function getConstraints(um = [], options = {}) {
    // Create a deep copy of the constraints to avoid any modification of the passed in constraints object.
    const constraints = cloneDeep(options.constraints || DEFAULT_CONSTRAINTS);

    if (um.indexOf('video') >= 0) {
        if (typeof constraints.video !== 'object' || constraints.video === null) {
            constraints.video = {};
        }

        // The "resolution" option is a shortcut and takes precendence.
        if (Resolutions[options.resolution]) {
            const r = Resolutions[options.resolution];

            constraints.video.height = { ideal: r.height };
            constraints.video.width = { ideal: r.width };
        }

        if (!constraints.video.height) {
            constraints.video.height = cloneDeep(DEFAULT_CONSTRAINTS.video.height);
        }
        if (!constraints.video.width) {
            constraints.video.width = cloneDeep(DEFAULT_CONSTRAINTS.video.width);
        }
        if (!constraints.video.frameRate) {
            constraints.video.frameRate = cloneDeep(DEFAULT_CONSTRAINTS.video.frameRate);
        }

        // Override the constraints on Safari because of the following webkit bug.
        // https://bugs.webkit.org/show_bug.cgi?id=210932
        // Camera doesn't start on older macOS versions if min/max constraints are specified.
        // TODO: remove this hack when the bug fix is available on Mojave, Sierra and High Sierra.
        if (browser.isWebKitBased()) {
            if (constraints.video.height && constraints.video.height.ideal) {
                constraints.video.height = { ideal: constraints.video.height.ideal };
            } else {
                logger.warn('Ideal camera height missing, camera may not start properly');
            }
            if (constraints.video.width && constraints.video.width.ideal) {
                constraints.video.width = { ideal: constraints.video.width.ideal };
            } else {
                logger.warn('Ideal camera width missing, camera may not start properly');
            }
        }
        if (options.cameraDeviceId) {
            constraints.video.deviceId = { exact: options.cameraDeviceId };
        } else if (browser.isMobileDevice()) {
            constraints.video.facingMode = options.facingMode || CameraFacingMode.USER;
        }
    } else {
        constraints.video = false;
    }

    if (um.indexOf('audio') >= 0) {
        if (!constraints.audio || typeof constraints.audio === 'boolean') {
            constraints.audio = {
                autoGainControl: !disableAGC && !disableAP,
                echoCancellation: !disableAEC && !disableAP,
                noiseSuppression: !disableNS && !disableAP
            };
            if (stereo) {
                Object.assign(constraints.audio, { channelCount: 2 });
            }
        } else {
            const allowedAudioProps = {
                autoGainControl: 'boolean',
                channelCount: 'number',
                echoCancellation: 'boolean',
                noiseSuppression: 'boolean'
            };

            const validConstraints = {};

            for (const [ key, value ] of Object.entries(constraints.audio)) {
                if (allowedAudioProps[key]) {
                    if (typeof value !== allowedAudioProps[key]) {
                        continue;
                    }
                    if (key === 'channelCount' && ![ 1, 2 ].includes(value)) {
                        continue;
                    }
                    validConstraints[key] = value;
                }
            }
            constraints.audio = validConstraints;
        }

        if (options.micDeviceId) {
            constraints.audio.deviceId = { exact: options.micDeviceId };
        }
    } else {
        constraints.audio = false;
    }

    return constraints;
}

/**
 * Checks if new list of available media devices differs from previous one.
 * @param {MediaDeviceInfo[]} newDevices - list of new devices.
 * @returns {boolean} - true if list is different, false otherwise.
 */
function compareAvailableMediaDevices(newDevices) {
    if (newDevices.length !== availableDevices.length) {
        return true;
    }

    /* eslint-disable newline-per-chained-call */

    return (
        newDevices.map(mediaDeviceInfoToJSON).sort().join('')
            !== availableDevices
                .map(mediaDeviceInfoToJSON).sort().join(''));

    /* eslint-enable newline-per-chained-call */

    /**
     *
     * @param info
     */
    function mediaDeviceInfoToJSON(info) {
        return JSON.stringify({
            deviceId: info.deviceId,
            facing: info.facing,
            groupId: info.groupId,
            kind: info.kind,
            label: info.label
        });
    }
}

/**
 * Sends analytics event with the passed device list.
 *
 * @param {Array<MediaDeviceInfo>} deviceList - List with info about the
 * available devices.
 * @returns {void}
 */
function sendDeviceListToAnalytics(deviceList) {
    const audioInputDeviceCount
        = deviceList.filter(d => d.kind === 'audioinput').length;
    const audioOutputDeviceCount
        = deviceList.filter(d => d.kind === 'audiooutput').length;
    const videoInputDeviceCount
        = deviceList.filter(d => d.kind === 'videoinput').length;
    const videoOutputDeviceCount
        = deviceList.filter(d => d.kind === 'videooutput').length;

    deviceList.forEach(device => {
        const attributes = {
            'audio_input_device_count': audioInputDeviceCount,
            'audio_output_device_count': audioOutputDeviceCount,
            'device_group_id': device.groupId,
            'device_id': device.deviceId,
            'device_kind': device.kind,
            'device_label': device.label,
            'video_input_device_count': videoInputDeviceCount,
            'video_output_device_count': videoOutputDeviceCount
        };

        Statistics.sendAnalytics(AnalyticsEvents.AVAILABLE_DEVICE, attributes);
    });
}

/**
 *
 */
class RTCUtils extends Listenable {
    /**
     *
     */
    constructor() {
        super();

        this._initOnce = false;
    }

    /**
     * Depending on the browser, sets difference instance methods for
     * interacting with user media and adds methods to native WebRTC-related
     * objects. Also creates an instance variable for peer connection
     * constraints.
     *
     * @param {Object} options
     * @returns {void}
     */
    init(options = {}) {
        if (typeof options.disableAEC === 'boolean') {
            disableAEC = options.disableAEC;
            logger.info(`Disable AEC: ${disableAEC}`);
        }
        if (typeof options.disableNS === 'boolean') {
            disableNS = options.disableNS;
            logger.info(`Disable NS: ${disableNS}`);
        }
        if (typeof options.disableAP === 'boolean') {
            disableAP = options.disableAP;
            logger.info(`Disable AP: ${disableAP}`);
        }
        if (typeof options.disableAGC === 'boolean') {
            disableAGC = options.disableAGC;
            logger.info(`Disable AGC: ${disableAGC}`);
        }
        if (typeof options.audioQuality?.stereo === 'boolean') {
            stereo = options.audioQuality.stereo;
            logger.info(`Stereo: ${stereo}`);
        }

        if (this._initOnce) {
            return;
        }

        // Anything beyond this point needs to be initialized only once.
        this._initOnce = true;

        window.clearInterval(availableDevicesPollTimer);
        availableDevicesPollTimer = undefined;

        screenObtainer.init(options);

        logger.info(`Audio output manager: ${Boolean(options.audioOutput?.manager)}`);
        if (options.audioOutput?.manager) {
            const onDeviceListChanged = devices => this._onDeviceListChangedForAudioOutput(devices);

            audioOutputManager.enable(options.audioOutput);
            this.addListener(RTCEvents.DEVICE_LIST_AVAILABLE, onDeviceListChanged);
            this.addListener(RTCEvents.DEVICE_LIST_CHANGED, onDeviceListChanged);
        }

        this.enumerateDevices(ds => {
            availableDevices = ds.slice(0);

            logger.debug('Available devices: ', availableDevices);
            sendDeviceListToAnalytics(availableDevices);

            this.eventEmitter.emit(
                RTCEvents.DEVICE_LIST_AVAILABLE,
                availableDevices);

            if (browser.supportsDeviceChangeEvent()) {
                navigator.mediaDevices.addEventListener(
                    'devicechange',
                    () => this.enumerateDevices(emptyFuncton));
            } else {
                // Periodically poll enumerateDevices() method to check if
                // list of media devices has changed.
                availableDevicesPollTimer = window.setInterval(
                    () => this.enumerateDevices(emptyFuncton),
                    AVAILABLE_DEVICES_POLL_INTERVAL_TIME);
            }
        });
    }

    /**
     * Attaches the given media stream to the given element.
     *
     * @param {*} element DOM element.
     * @param {*} stream MediaStream.
     * @param {JitsiTrack} [track] - The track the stream belongs to.
     * @returns Promise<void> - rejected with the setSinkId error if the audio output device could not be applied.
     */
    attachMediaStream(element, stream, track) {
        if (element) {
            element.srcObject = stream;
        }

        if (element && isAudioOutputManagerEnabled() && this.isDeviceChangeAvailable('output')) {
            return audioOutputManager.attach(element, stream, track);
        }

        // A new element already plays out of the default output, switching it to 'default' is a needless device switch.
        if (element && stream
                && this.isDeviceChangeAvailable('output')
                && stream.getAudioTracks().length
                && !this.isSinkApplied(element, audioOutputDeviceId)) {
            return element.setSinkId(this.toSinkId(audioOutputDeviceId)).catch(ex => {
                logger.warn(
                    'Failed to set audio output device for the element. Default audio output device will be used'
                        + ' instead',
                    element?.id,
                    new JitsiTrackError(ex, null, [ 'audiooutput' ]));
                this.reloadMediaElement(element, stream, ex);

                return Promise.reject(ex);
            });
        }

        return Promise.resolve();
    }

    /**
     * Whether the element already plays out of the given audio output device. The default output has two ids.
     *
     * @param {HTMLMediaElement} element - The element.
     * @param {string} deviceId - The audio output device id.
     * @returns {boolean}
     */
    isSinkApplied(element, deviceId) {
        return element.sinkId === deviceId || (isDefaultAudioOutput(element.sinkId) && isDefaultAudioOutput(deviceId));
    }

    /**
     * Reloads the stream of an element whose setSinkId call was aborted. Chromium can leave the element silent after
     * an aborted sink switch while media keeps arriving; reassigning srcObject rebuilds its renderer on the current
     * sink. Other errors reject before any switch is attempted, so they leave the element as it was.
     *
     * @param {HTMLMediaElement} element - The element.
     * @param {MediaStream} stream - The stream the element is expected to play.
     * @param {Error} error - The setSinkId error.
     * @returns {void}
     */
    reloadMediaElement(element, stream, error) {
        // The element was detached or given another stream while setSinkId was pending.
        if (error?.name !== 'AbortError' || !element || !stream || element.srcObject !== stream) {
            return;
        }

        const wasPlaying = !element.paused;

        logger.info(`Reloading the stream of ${element.id} after a failed audio output device change`);
        element.srcObject = null;
        element.srcObject = stream;
        wasPlaying && element.play()?.catch(e => logger.warn(`Failed to resume ${element.id}`, e));
    }

    /**
     *
     * @param {Function} callback
     */
    enumerateDevices(callback) {
        navigator.mediaDevices.enumerateDevices()
            .then(devices => {
                this._updateKnownDevices(devices);
                callback(devices);
            })
            .catch(error => {
                logger.warn(`Failed to  enumerate devices. ${error}`);
                this._updateKnownDevices([]);
                callback([]);
            });
    }

    /**
     * Acquires a media stream via getUserMedia that
     * matches the given constraints
     *
     * @param {array} umDevices which devices to acquire (e.g. audio, video)
     * @param {Object} constraints - Stream specifications to use.
     * @param {number} timeout - The timeout in ms for GUM.
     * @returns {Promise}
     */
    _getUserMedia(umDevices, constraints = {}, timeout = 0) {
        return new Promise((resolve, reject) => {
            let gumTimeout, timeoutExpired = false;

            if (isValidNumber(timeout) && timeout > 0) {
                gumTimeout = setTimeout(() => {
                    timeoutExpired = true;
                    gumTimeout = undefined;

                    const timeoutError = new JitsiTrackError(JitsiTrackErrors.TIMEOUT);

                    RTCStats.sendStatsEntry(RTCStatsEvents.GET_USER_MEDIA_ERROR_EVENT, null, {
                        devices: umDevices,
                        message: timeoutError.message,
                        name: timeoutError.name
                    });

                    reject(timeoutError);
                }, timeout);
            }

            const startTime = Date.now();

            // Read before the browser shows its prompt, an answer at the prompt changes them.
            const statesBefore = this._getPermissionStates(umDevices);

            navigator.mediaDevices.getUserMedia(constraints)
                .then(stream => {
                    logger.info('onUserMediaSuccess');
                    this._updateGrantedPermissions(umDevices, stream);
                    if (timeoutExpired) {
                        // The caller already got the timeout error, so nobody else will release the devices.
                        logger.warn('getUserMedia resolved after the timeout, stopping the tracks');
                        stream.getTracks().forEach(track => track.stop());
                    } else {
                        if (typeof gumTimeout !== 'undefined') {
                            clearTimeout(gumTimeout);
                        }
                        resolve(stream);
                    }
                })
                .catch(async error => {
                    const elapsed = Date.now() - startTime;
                    const states = await statesBefore;
                    const reason = await this._getPermissionDenialReason(error, umDevices, elapsed, states);

                    logger.warn(`Failed to get access to local media. ${error} ${JSON.stringify(constraints)}`
                        + `${reason ? ` denied by ${reason}` : ''}`);
                    const jitsiError = new JitsiTrackError(error, constraints, umDevices, reason);

                    if (!timeoutExpired) {
                        // Skip emitting when the timeout already fired and reported the failure,
                        // to avoid double-reporting a single gUM call.
                        RTCStats.sendStatsEntry(RTCStatsEvents.GET_USER_MEDIA_ERROR_EVENT, null, {
                            constraint: error.constraint,
                            devices: umDevices,
                            message: error.message,
                            name: error.name
                        });

                        if (typeof gumTimeout !== 'undefined') {
                            clearTimeout(gumTimeout);
                        }
                        reject(jitsiError);
                    }

                    if (jitsiError.name === JitsiTrackErrors.PERMISSION_DENIED) {
                        this._updateGrantedPermissions(umDevices, undefined, reason, states);
                    }
                });
        });
    }

    /**
     * Acquire a display stream via the screenObtainer. This requires extra
     * logic compared to use screenObtainer versus normal device capture logic
     * in RTCUtils#_getUserMedia.
     *
     * @param {Object} options - Optional parameters.
     * @returns {Promise} A promise which will be resolved with an object which
     * contains the acquired display stream. If desktop sharing is not supported
     * then a rejected promise will be returned.
     */
    _getDesktopMedia(options) {
        if (!screenObtainer.isSupported()) {
            return Promise.reject(new Error('Desktop sharing is not supported!'));
        }

        return new Promise((resolve, reject) => {
            screenObtainer.obtainStream(
                stream => {
                    resolve(stream);
                },
                error => {
                    reject(error);
                },
                options);
        });
    }

    /**
     * Private utility for determining if the passed in MediaStream contains
     * tracks of the type(s) specified in the requested devices.
     *
     * @param {string[]} requestedDevices - The track types that are expected to
     * be includes in the stream.
     * @param {MediaStream} stream - The MediaStream to check if it has the
     * expected track types.
     * @returns {string[]} An array of string with the missing track types. The
     * array will be empty if all requestedDevices are found in the stream.
     */
    _getMissingTracks(requestedDevices = [], stream) {
        const missingDevices = [];

        const audioDeviceRequested = requestedDevices.includes('audio');
        const audioTracksReceived
            = stream && stream.getAudioTracks().length > 0;

        if (audioDeviceRequested && !audioTracksReceived) {
            missingDevices.push('audio');
        }

        const videoDeviceRequested = requestedDevices.includes('video');
        const videoTracksReceived
            = stream && stream.getVideoTracks().length > 0;

        if (videoDeviceRequested && !videoTracksReceived) {
            missingDevices.push('video');
        }

        return missingDevices;
    }

    /**
     * Passes a new device list to the audio output manager while the audio output device can be changed, so that it
     * doesn't call setSinkId after the probe has turned the change off.
     *
     * @param {MediaDeviceInfo[]} devices - The available devices.
     * @returns {void}
     */
    _onDeviceListChangedForAudioOutput(devices) {
        this.isDeviceChangeAvailable('output') && audioOutputManager.onDeviceListChanged(devices);
    }

    /**
     * Event handler for the 'devicechange' event.
     *
     * @param {MediaDeviceInfo[]} devices - list of media devices.
     * @emits RTCEvents.DEVICE_LIST_CHANGED
     */
    _onMediaDevicesListChanged(devicesReceived) {
        availableDevices = devicesReceived.slice(0);
        logger.info('list of media devices has changed:', availableDevices);

        sendDeviceListToAnalytics(availableDevices);

        // Used by tracks to update the real device id before the consumer of lib-jitsi-meet receives the
        // new device list.
        this.eventEmitter.emit(RTCEvents.DEVICE_LIST_WILL_CHANGE, availableDevices);

        this.eventEmitter.emit(RTCEvents.DEVICE_LIST_CHANGED, availableDevices);
    }

    /**
     * Update known devices.
     *
     * @param {Array<Object>} pds - The new devices.
     * @returns {void}
     *
     * NOTE: Use this function as a shared callback to handle both the devicechange event and the
     * polling implementations.
     * This prevents duplication and works around a chrome bug (verified to occur on 68) where devicechange
     * fires twice in a row, which can cause async post devicechange processing to collide.
     */
    _updateKnownDevices(pds) {
        if (compareAvailableMediaDevices(pds)) {
            this._onMediaDevicesListChanged(pds);
        }
    }

    /**
     * Finds out why getUserMedia was denied access to the devices.
     *
     * @param {Error} error - The getUserMedia error.
     * @param {Array<string>} umDevices - The requested devices.
     * @param {number} elapsed - How long getUserMedia took to fail, in ms.
     * @param {Object} states - The Permissions API states of the devices from before the call.
     * @returns {Promise<PermissionDenialReason|undefined>} - Undefined when the error isn't a permission denial.
     */
    _getPermissionDenialReason(error, umDevices, elapsed, states = {}) {
        const { message = '', name } = error ?? {};

        if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
            if (/denied by system/i.test(message)) {
                return Promise.resolve(PermissionDenialReason.OS);
            }
            if (umDevices.some(type => this._isBlockedByPolicy(type))) {
                return Promise.resolve(PermissionDenialReason.POLICY);
            }

            const known = umDevices.map(type => states[type]).filter(Boolean);

            if (known.includes(MediaPermissionState.DENIED)) {
                return Promise.resolve(PermissionDenialReason.BROWSER);
            }

            // Allowed for the site and by the policy, so only the system is left to block it. Where the page doesn't
            // report its policy (Firefox, Safari) the policy could be the cause too.
            if (typeof document !== 'undefined' && document.featurePolicy
                    && known.length === umDevices.length
                    && known.every(state => state === MediaPermissionState.GRANTED)) {
                return Promise.resolve(PermissionDenialReason.OS);
            }

            return Promise.resolve(
                elapsed < PROMPT_ANSWER_MIN_TIME ? PermissionDenialReason.BROWSER : PermissionDenialReason.USER);
        }

        // Firefox on macOS reports a device blocked by the OS as not found, tell it apart from a missing device. The
        // error is also thrown while another Firefox tab captures the device.
        if (name === 'NotFoundError' && browser.isFirefox() && browser.isMacOS() && !/concurrent/i.test(message)) {
            const timeout = new Promise(resolve => setTimeout(resolve, DENIAL_CHECK_TIMEOUT));

            return Promise.race([ navigator.mediaDevices.enumerateDevices(), timeout ])
                .then(devices => {
                    const found = Array.isArray(devices)
                        && umDevices.every(type => devices.some(device => device.kind === `${type}input`));

                    return found ? PermissionDenialReason.OS : undefined;
                })
                .catch(() => undefined);
        }

        return Promise.resolve();
    }

    /**
     * Reads the Permissions API states of the requested devices.
     *
     * @param {Array<string>} umDevices - The requested devices.
     * @returns {Promise<Object>} - The states by device, undefined where the Permissions API doesn't report one.
     */
    _getPermissionStates(umDevices) {
        const query = type => {
            try {
                return navigator.permissions.query({ name: PERMISSION_NAMES[type] }).then(status => status.state);
            } catch (error) {
                return Promise.reject(error);
            }
        };

        const states = Promise.all(umDevices.map(type => query(type).then(state => [ type, state ], () => [ type ])))
            .then(entries => Object.fromEntries(entries));
        const timeout = new Promise(resolve => setTimeout(() => resolve({}), DENIAL_CHECK_TIMEOUT));

        return Promise.race([ states, timeout ]);
    }

    /**
     * Whether the page's permissions policy blocks a device, e.g. in an iframe without the allow attribute. Only
     * Chromium reports it.
     *
     * @param {string} type - The device, audio or video.
     * @returns {boolean}
     */
    _isBlockedByPolicy(type) {
        return typeof document !== 'undefined'
            && document.featurePolicy?.allowsFeature?.(PERMISSION_NAMES[type]) === false;
    }

    /**
     * Updates the granted permissions based on the options we requested and the
     * streams we received.
     * @param um the options we requested to getUserMedia.
     * @param stream the stream we received from calling getUserMedia.
     * @param {PermissionDenialReason} [reason] - Why access was denied, when getUserMedia failed.
     * @param {Object} [states] - The Permissions API states of the devices from before the call.
     */
    _updateGrantedPermissions(um, stream, reason, states = {}) {
        const audioTracksReceived
            = Boolean(stream) && stream.getAudioTracks().length > 0;
        const videoTracksReceived
            = Boolean(stream) && stream.getVideoTracks().length > 0;
        const grantedPermissions = {};
        const statuses = {};
        const isDenied = type => {
            switch (reason) {
            case PermissionDenialReason.BROWSER:
                // A combined request fails for every device, the site settings block only the ones they deny.
                return Object.values(states).includes(MediaPermissionState.DENIED)
                    ? states[type] === MediaPermissionState.DENIED
                    : states[type] !== MediaPermissionState.GRANTED;
            case PermissionDenialReason.POLICY:
                return this._isBlockedByPolicy(type);
            case PermissionDenialReason.USER:
                // The prompt asks only for the devices that weren't granted.
                return states[type] !== MediaPermissionState.GRANTED;
            default:
                return true;
            }
        };
        const addStatus = (type, received) => {
            if (received) {
                statuses[type] = { state: MediaPermissionState.GRANTED };
            } else if (!stream && isDenied(type)) {
                statuses[type] = {
                    ...reason && { reason },
                    state: MediaPermissionState.DENIED
                };
            }
        };

        if (um.indexOf('video') !== -1) {
            grantedPermissions.video = videoTracksReceived;
            addStatus('video', videoTracksReceived);
        }
        if (um.indexOf('audio') !== -1) {
            grantedPermissions.audio = audioTracksReceived;
            addStatus('audio', audioTracksReceived);
        }

        this.eventEmitter.emit(RTCEvents.PERMISSIONS_CHANGED, grantedPermissions, statuses);
    }

    /**
     * Gets streams from specified device types. This function intentionally
     * ignores errors for upstream to catch and handle instead.
     *
     * @param {Object} options - A hash describing what devices to get and
     * relevant constraints.
     * @param {string[]} options.devices - The types of media to capture. Valid
     * values are "desktop", "audio", and "video".
     * @param {Object} [options.desktopSharingFrameRate]
     * @param {Object} [options.desktopSharingFrameRate.min] - Minimum fps
     * @param {Object} [options.desktopSharingFrameRate.max] - Maximum fps
     * @param {string} [options.desktopSharingSourceDevice] - The device id or
     * label for a video input source that should be used for screensharing.
     * @param {string[]} [options.desktopSharingSources] - The types of sources ("screen", "window", etc)
     * from which the user can select what to share.
     * @param {string} [options.cameraDeviceId] - Camera device id
     * @param {string} [options.micDeviceId] - Microphone device id
     * @param {string} [options.resolution] - Resolution constraints
     * @param {IStreamEffect[]} [options.effects] - Optional effects array for the track
     * @param {ITrackConstraints} [options.constraints] - The constraints to use for
     * the audio and video tracks.
     * @returns {Promise<IStreamInfo[]>} The promise, when successful, will return an array of
     * meta data for the requested device type, which includes the stream and
     * track. If an error occurs, it will be deferred to the caller for
     * handling.
     */
    obtainAudioAndVideoPermissions(options) {
        const {
            timeout,
            ...otherOptions
        } = options;

        const mediaStreamsMetaData = [];
        let constraints = {};

        // Declare private functions to be used in the promise chain below.
        // These functions are declared in the scope of this function because
        // they are not being used anywhere else, so only this function needs to
        // know about them.

        /**
         * Executes a request for desktop media if specified in options.
         *
         * @returns {Promise}
         */
        const maybeRequestDesktopDevice = function() {
            const umDevices = otherOptions.devices || [];
            const isDesktopDeviceRequested
                = umDevices.indexOf('desktop') !== -1;

            if (!isDesktopDeviceRequested) {
                return Promise.resolve();
            }

            const {
                desktopSharingSourceDevice,
                desktopSharingSources,
                resolution
            } = otherOptions;

            // Attempt to use a video input device as a screenshare source if
            // the option is defined.
            if (desktopSharingSourceDevice) {
                const matchingDevice
                    = availableDevices && availableDevices.find(device =>
                        device.kind === 'videoinput'
                            && (device.deviceId === desktopSharingSourceDevice
                            || device.label === desktopSharingSourceDevice));

                if (!matchingDevice) {
                    return Promise.reject(new JitsiTrackError(
                        { name: 'ConstraintNotSatisfiedError' },
                        {},
                        [ desktopSharingSourceDevice ]
                    ));
                }

                const requestedDevices = [ 'video' ];
                const deviceConstraints = {
                    video: {
                        deviceId: matchingDevice.deviceId

                        // frameRate is omited here on purpose since this is a device that we'll pretend is a screen.
                    }
                };

                return this._getUserMedia(requestedDevices, deviceConstraints, timeout)
                    .then(stream => {
                        return {
                            sourceType: 'device',
                            stream
                        };
                    });
            }

            return this._getDesktopMedia({
                desktopSharingSources,
                resolution });
        }.bind(this);

        /**
         * Creates a meta data object about the passed in desktopStream and
         * pushes the meta data to the internal array mediaStreamsMetaData to be
         * returned later.
         *
         * @param {MediaStreamTrack} desktopStream - A track for a desktop
         * capture.
         * @returns {void}
         */
        const maybeCreateAndAddDesktopTrack = function(desktopStream) {
            if (!desktopStream) {
                return;
            }

            const { stream, sourceId, sourceType } = desktopStream;

            const desktopAudioTracks = stream.getAudioTracks();

            if (desktopAudioTracks.length) {
                const desktopAudioStream = new MediaStream(desktopAudioTracks);

                mediaStreamsMetaData.push({
                    sourceId,
                    sourceType,
                    stream: desktopAudioStream,
                    track: desktopAudioStream.getAudioTracks()[0]
                });
            }

            const desktopVideoTracks = stream.getVideoTracks();

            if (desktopVideoTracks.length) {
                const desktopVideoStream = new MediaStream(desktopVideoTracks);

                mediaStreamsMetaData.push({
                    sourceId,
                    sourceType,
                    stream: desktopVideoStream,
                    track: desktopVideoStream.getVideoTracks()[0],
                    videoType: VideoType.DESKTOP
                });
            }
        };

        /**
         * Executes a request for audio and/or video, as specified in options.
         * By default both audio and video will be captured if options.devices
         * is not defined.
         *
         * @returns {Promise}
         */
        const maybeRequestCaptureDevices = function() {
            const umDevices = otherOptions.devices || [ 'audio', 'video' ];
            const requestedCaptureDevices = umDevices.filter(device => device === 'audio' || device === 'video');

            if (!requestedCaptureDevices.length) {
                return Promise.resolve();
            }

            constraints = getConstraints(requestedCaptureDevices, otherOptions);

            logger.info('Got media constraints: ', JSON.stringify(constraints));

            return this._getUserMedia(requestedCaptureDevices, constraints, timeout);
        }.bind(this);

        /**
         * Splits the passed in media stream into separate audio and video
         * streams and creates meta data objects for each and pushes them to the
         * internal array mediaStreamsMetaData to be returned later.
         *
         * @param {MediaStreamTrack} avStream - A track for with audio and/or
         * video track.
         * @returns {void}
         */
        const maybeCreateAndAddAVTracks = function(avStream) {
            if (!avStream) {
                return;
            }

            const audioTracks = avStream.getAudioTracks();

            if (audioTracks.length) {
                const audioStream = new MediaStream(audioTracks);

                mediaStreamsMetaData.push({
                    constraints: constraints.audio,
                    effects: otherOptions.effects,
                    stream: audioStream,
                    track: audioStream.getAudioTracks()[0]
                });
            }

            const videoTracks = avStream.getVideoTracks();

            if (videoTracks.length) {
                const videoStream = new MediaStream(videoTracks);

                mediaStreamsMetaData.push({
                    constraints: constraints.video,
                    effects: otherOptions.effects,
                    stream: videoStream,
                    track: videoStream.getVideoTracks()[0],
                    videoType: VideoType.CAMERA
                });
            }
        };

        return maybeRequestDesktopDevice()
            .then(maybeCreateAndAddDesktopTrack)
            .then(maybeRequestCaptureDevices)
            .then(maybeCreateAndAddAVTracks)
            .then(() => mediaStreamsMetaData)
            .catch(error => {
                mediaStreamsMetaData.forEach(({ stream }) => {
                    this.stopMediaStream(stream);
                });

                return Promise.reject(error);
            });
    }

    /**
     * Returns true if changing the input (camera / microphone) or output
     * (audio) device is supported and false if not.
     * @params {string} [deviceType] - type of device to change. Default is
     *      undefined or 'input', 'output' - for audio output device change.
     * @returns {boolean} true if available, false otherwise.
     */
    isDeviceChangeAvailable(deviceType) {
        if (deviceType === 'output' || deviceType === 'audiooutput') {
            return isAudioOutputDeviceChangeAvailable;
        }

        return true;
    }

    /**
     * A method to handle stopping of the stream.
     * One point to handle the differences in various implementations.
     * @param mediaStream MediaStream object to stop.
     */
    stopMediaStream(mediaStream) {
        if (!mediaStream) {
            return;
        }

        mediaStream.getTracks().forEach(track => {
            if (track.stop) {
                track.stop();
            }
        });

        // leave stop for implementation still using it
        if (mediaStream.stop) {
            mediaStream.stop();
        }

        // The MediaStream implementation of the react-native-webrtc project has
        // an explicit release method that is to be invoked in order to release
        // used resources such as memory.
        if (mediaStream.release) {
            mediaStream.release();
        }
    }

    /**
     * Returns whether the desktop sharing is enabled or not.
     * @returns {boolean}
     */
    isDesktopSharingEnabled() {
        return screenObtainer.isSupported();
    }

    /**
     * Sets current audio output device.
     * @param {string} deviceId - id of 'audiooutput' device from
     *      navigator.mediaDevices.enumerateDevices(), 'default' for default
     *      device
     * @returns {Promise} - resolves when audio output is changed, is rejected
     *      otherwise. With the audio output manager, see {@link AudioOutputManager.setDevice}.
     */
    setAudioOutputDevice(deviceId) {
        if (!this.isDeviceChangeAvailable('output')) {
            return Promise.reject(
                new Error('Audio output device change is not supported'));
        }

        if (isAudioOutputManagerEnabled()) {
            return audioOutputManager.setDevice(deviceId);
        }

        return featureDetectionAudioEl.setSinkId(this.toSinkId(deviceId))
            .then(() => {
                audioOutputDeviceId = deviceId;

                logger.debug(`Audio output device set to ${deviceId}`);

                this.eventEmitter.emit(RTCEvents.AUDIO_OUTPUT_DEVICE_CHANGED,
                    deviceId);
            });
    }

    /**
     * Sets the capture frame rate for desktop tracks.
     *
     * @param {number} maxFps - max fps to be used as the capture frame rate.
     * @returns {void}
     */
    setDesktopSharingFrameRate(maxFps) {
        screenObtainer.setDesktopSharingFrameRate(maxFps);
    }

    /**
     * Returns the sink id to pass to setSinkId for an audio output device id. The default output is always passed as
     * '', which every browser accepts; 'default' is a device id only on Chromium.
     *
     * @param {string} deviceId - The audio output device id.
     * @returns {string}
     */
    toSinkId(deviceId) {
        return isDefaultAudioOutput(deviceId) ? '' : deviceId;
    }

    /**
     * Returns currently used audio output device id, '' stands for default
     * device
     * @returns {string}
     */
    getAudioOutputDevice() {
        return isAudioOutputManagerEnabled() ? audioOutputManager.getDevice() : audioOutputDeviceId;
    }

    /**
     * Returns list of available media devices if its obtained, otherwise an
     * empty array is returned/
     * @returns {Array} list of available media devices.
     */
    getCurrentlyAvailableMediaDevices() {
        return availableDevices;
    }

    /**
     * Returns event data for device to be reported to stats.
     * @returns {MediaDeviceInfo} device.
     */
    getEventDataForActiveDevice(device) {
        const deviceList = [];
        const deviceData = {
            deviceId: device.deviceId,
            groupId: device.groupId,
            kind: device.kind,
            label: device.label
        };

        deviceList.push(deviceData);

        return { deviceList };
    }

    /**
     * Returns <tt>true<tt/> if a WebRTC MediaStream identified by given stream
     * ID is considered a valid "user" stream which means that it's not a
     * "receive only" stream nor a "mixed" JVB stream.
     *
     * Clients that implement Unified Plan, such as Firefox use recvonly
     * "streams/channels/tracks" for receiving remote stream/tracks, as opposed
     * to Plan B where there are only 3 channels: audio, video and data.
     *
     * @param {string} streamId The id of WebRTC MediaStream.
     * @returns {boolean}
     */
    isUserStreamById(streamId) {
        return streamId && streamId !== 'mixedmslabel' && streamId !== 'default';
    }
}


export default new RTCUtils();
