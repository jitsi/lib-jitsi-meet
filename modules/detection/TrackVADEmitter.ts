import { getLogger } from '@jitsi/logger';

import JitsiLocalTrack from '../RTC/JitsiLocalTrack';
import RTC from '../RTC/RTC';
import EventEmitter from '../util/EventEmitter';
import { createAudioContext } from '../webaudio/WebAudioUtils';

import { DetectionEvents } from './DetectionEvents';

const logger = getLogger('vad:TrackVADEmitter');

/**
 * The name the PCM capture processor is registered with in the audio worklet.
 */
export const PCM_PROCESSOR_NAME = 'jitsi-vad-pcm-capture';

/**
 * The PCM capture processor, run in the audio worklet: it collects the (mono) samples of its input in buffers of
 * {@code bufferSize} samples and posts each full buffer to the node, as a ScriptProcessorNode of that buffer size
 * hands them over. Any message to the processor drops the samples collected so far. It is kept as a string, loaded
 * from a blob URL, so that it needs neither a build step nor a file of its own.
 */
export const PCM_PROCESSOR_SOURCE = `
class PCMCaptureProcessor extends AudioWorkletProcessor {
    constructor(options) {
        super();
        this._buffer = new Float32Array(options.processorOptions.bufferSize);
        this._length = 0;
        this.port.onmessage = () => {
            this._length = 0;
        };
    }

    process(inputs) {
        const samples = inputs[0] && inputs[0][0];

        if (samples) {
            let offset = 0;

            while (offset < samples.length) {
                const count = Math.min(samples.length - offset, this._buffer.length - this._length);

                this._buffer.set(samples.subarray(offset, offset + count), this._length);
                this._length += count;
                offset += count;

                if (this._length === this._buffer.length) {
                    this.port.postMessage(this._buffer);
                    this._length = 0;
                }
            }
        }

        return true;
    }
}

registerProcessor('${PCM_PROCESSOR_NAME}', PCMCaptureProcessor);
`;

export interface IVadProcessor {
    calculateAudioFrameVAD: (pcmSample: Float32Array | number[]) => number;
    getRequiredPCMFrequency: () => number;
    getSampleLength: () => number;
}

export type AudioContextType = AudioContext;
export type ScriptProcessorNodeType = ScriptProcessorNode;
export type MediaStreamAudioSourceNodeType = MediaStreamAudioSourceNode;

/**
 * Connects an audio JitsiLocalTrack to a vadProcessor using a WebAudio AudioWorkletNode, or a ScriptProcessorNode where
 * the audio worklet cannot be loaded: in Safari 14.0, which has no AudioWorklet, or under a Content Security Policy which
 * does not allow blob: scripts.
 * Once an object is created audio from the local track flows through the processing node as raw PCM.
 * The PCM is processed by the injected vad module and a voice activity detection score is obtained, the
 * score is published to consumers via an EventEmitter.
 * After work is done with this service the destroy method needs to be called for a proper cleanup.
 *
 * @fires VAD_SCORE_PUBLISHED
 */
export default class TrackVADEmitter extends EventEmitter {
    private _procNodeSampleRate: number;
    private _vadProcessor: IVadProcessor;
    private _localTrack: JitsiLocalTrack;
    private _bufferResidue: Float32Array;
    private _audioContext: AudioContextType;
    private _vadSampleSize: number;
    private _audioSource!: MediaStreamAudioSourceNodeType;
    private _audioProcessingNode!: AudioWorkletNode | ScriptProcessorNodeType;
    private _destroyed?: boolean;

    /**
     * Constructor.
     *
     * @param {number} procNodeSampleRate - The number of PCM samples the processing node hands over at a time. Possible
     *  values  256, 512, 1024, 2048, 4096, 8192, 16384, the buffer sizes a ScriptProcessorNode accepts.
     * @param {Object} vadProcessor - VAD processor that allows us to calculate VAD score for PCM samples.
     * @param {JitsiLocalTrack} jitsiLocalTrack - JitsiLocalTrack corresponding to micDeviceId.
     */
    constructor(procNodeSampleRate: number, vadProcessor: IVadProcessor, jitsiLocalTrack: JitsiLocalTrack) {
        super();

        /**
         * The number of PCM samples the processing node hands over at a time.
         */
        this._procNodeSampleRate = procNodeSampleRate;

        /**
         * VAD Processor that allows us to calculate VAD score for PCM samples
         */
        this._vadProcessor = vadProcessor;

        /**
         * The JitsiLocalTrack instance.
         */
        this._localTrack = jitsiLocalTrack;

        /**
         * Buffer to hold residue PCM resulting after the processing node handed over PCM.
         */
        this._bufferResidue = new Float32Array([]);

        /**
         * The AudioContext instance with the preferred sample frequency.
         */
        this._audioContext = createAudioContext({ sampleRate: vadProcessor.getRequiredPCMFrequency() });

        /**
         * PCM Sample size expected by the VAD Processor instance. We cache it here as this value is used extensively,
         * saves a couple of function calls.
         */
        this._vadSampleSize = vadProcessor.getSampleLength();

        /**
         * Event listener functions that will be called by the processing node with raw PCM data, depending on the set
         * sample rate.
         */
        this._onAudioProcess = this._onAudioProcess.bind(this);
        this._onWorkletMessage = this._onWorkletMessage.bind(this);
    }

    /**
     * Factory method that sets up all the necessary components for the creation of the TrackVADEmitter.
     *
     * @param {string} micDeviceId - Target microphone device id.
     * @param {number} procNodeSampleRate - Sample rate of the proc node.
     * @param {Object} vadProcessor -Module that calculates the voice activity score for a certain audio PCM sample.
     * The processor needs to implement the following functions:
     * - <tt>getSampleLength()</tt> - Returns the sample size accepted by getSampleLength.
     * - <tt>getRequiredPCMFrequency()</tt> - Returns the PCM frequency at which the processor operates.
     * - <tt>calculateAudioFrameVAD(pcmSample)</tt> - Process a 32 float pcm sample of getSampleLength size.
     * @returns {Promise<TrackVADEmitter>} - Promise resolving in a new instance of TrackVADEmitter.
     */
    static create(
            micDeviceId: string,
            procNodeSampleRate: number,
            vadProcessor: IVadProcessor
    ): Promise<TrackVADEmitter> {
        return RTC.obtainAudioAndVideoPermissions({
            devices: [ 'audio' ],
            micDeviceId
        }).then((localTrack: JitsiLocalTrack[]) => {
            // We only expect one audio track when specifying a device id.
            if (!localTrack[0]) {
                throw new Error(`Failed to create jitsi local track for device id: ${micDeviceId}`);
            }

            const emitter = new TrackVADEmitter(procNodeSampleRate, vadProcessor, localTrack[0]);

            // Release the track and the audio context on a failure. The vadProcessor life cycle is handled by whoever
            // created this instance.
            return emitter._initializeAudioContext()
                .then(() => emitter)
                .catch(error => {
                    emitter.destroy();

                    throw error;
                });
        });
    }

    /**
     * Sets up the audio graph in the AudioContext.
     *
     * @returns {Promise<void>}
     */
    async _initializeAudioContext(): Promise<void> {
        this._audioSource = this._audioContext.createMediaStreamSource(this._localTrack.stream);

        try {
            this._audioProcessingNode = await this._createWorkletNode();
        } catch (error) {
            logger.warn('Cannot load the audio worklet, falling back to a ScriptProcessorNode', error);

            // We don't need stereo for determining the VAD score so we create a single channel processing node.
            this._audioProcessingNode = this._audioContext.createScriptProcessor(this._procNodeSampleRate, 1, 1);
        }
    }

    /**
     * Creates the AudioWorkletNode which hands over the PCM of the track, off the main thread.
     *
     * @returns {Promise<AudioWorkletNode>}
     */
    async _createWorkletNode(): Promise<AudioWorkletNode> {
        const url = URL.createObjectURL(new Blob([ PCM_PROCESSOR_SOURCE ], { type: 'application/javascript' }));

        try {
            await this._audioContext.audioWorklet.addModule(url);
        } finally {
            URL.revokeObjectURL(url);
        }

        // We don't need stereo for determining the VAD score so the input is mixed down to a single channel.
        return new AudioWorkletNode(this._audioContext, PCM_PROCESSOR_NAME, {
            channelCount: 1,
            channelCountMode: 'explicit',
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [ 1 ],
            processorOptions: {
                bufferSize: this._procNodeSampleRate
            }
        });
    }

    /**
     * ScriptProcessorNode callback, the input parameters contains the PCM audio that is then sent to rnnoise.
     *
     * @param {AudioProcessingEvent} audioEvent - Audio event.
     * @returns {void}
     * @fires VAD_SCORE_PUBLISHED
     */
    _onAudioProcess(audioEvent: AudioProcessingEvent): void {
        this._processPCM(audioEvent.inputBuffer.getChannelData(0));
    }

    /**
     * AudioWorkletNode message handler, the message contains the PCM audio that is then sent to rnnoise.
     *
     * @param {MessageEvent} event - Message from the PCM capture processor.
     * @returns {void}
     * @fires VAD_SCORE_PUBLISHED
     */
    _onWorkletMessage(event: MessageEvent<Float32Array>): void {
        this._processPCM(event.data);
    }

    /**
     * Rnnoise only accepts PCM samples of 480 bytes whereas the processing node can't sample at a multiple
     * of 480 thus after each time it hands over PCM there will remain and PCM buffer residue equal
     * to _procNodeSampleRate / 480 which will be added to the next sample buffer and so on.
     *
     * @param {Float32Array} inData - The PCM handed over by the processing node.
     * @returns {void}
     * @fires VAD_SCORE_PUBLISHED
     */
    _processPCM(inData: Float32Array): void {
        // Prepend the residue PCM buffer from the previous process callback.
        const completeInData = [ ...this._bufferResidue, ...inData ];
        const sampleTimestamp = Date.now();

        let i = 0;

        for (; i + this._vadSampleSize < completeInData.length; i += this._vadSampleSize) {
            const pcmSample = completeInData.slice(i, i + this._vadSampleSize);

            // The VAD processor might change the values inside the array so we make a copy.
            const vadScore = this._vadProcessor.calculateAudioFrameVAD(pcmSample.slice());

            this.emit(DetectionEvents.VAD_SCORE_PUBLISHED, {
                deviceId: this._localTrack.getDeviceId(),
                pcmData: pcmSample,
                score: vadScore,
                timestamp: sampleTimestamp
            });
        }

        this._bufferResidue = new Float32Array(completeInData.slice(i, completeInData.length));
    }

    /**
     * Connects the nodes in the AudioContext to start the flow of audio data.
     *
     * @returns {void}
     */
    _connectAudioGraph(): void {
        if ('port' in this._audioProcessingNode) {
            this._audioProcessingNode.port.onmessage = this._onWorkletMessage;
        } else {
            this._audioProcessingNode.onaudioprocess = this._onAudioProcess;
        }
        this._audioSource.connect(this._audioProcessingNode);
        this._audioProcessingNode.connect(this._audioContext.destination);
    }

    /**
     * Disconnects the nodes in the AudioContext.
     *
     * @returns {void}
     */
    _disconnectAudioGraph(): void {
        // The setup of the audio graph failed, so nothing was connected.
        if (!this._audioProcessingNode) {
            return;
        }

        if ('port' in this._audioProcessingNode) {
            // Drop the PCM still on its way, and have the processor drop what it collected for its next buffer.
            this._audioProcessingNode.port.onmessage = null;
            this._audioProcessingNode.port.postMessage('reset');
        } else {
            // Even thought we disconnect the processing node it seems that some callbacks remain queued,
            // resulting in calls with and uninitialized context.
            // eslint-disable-next-line  @typescript-eslint/no-empty-function
            this._audioProcessingNode.onaudioprocess = () => {};
        }
        this._audioProcessingNode.disconnect();
        this._audioSource.disconnect();
    }

    /**
     * Cleanup potentially acquired resources.
     *
     * @returns {void}
     */
    _cleanupResources(): void {
        this._disconnectAudioGraph();
        this._localTrack.stopStream();

        // The context keeps running, with the processing node in it, until it is closed.
        this._audioContext.close().catch(error => logger.error('Failed to close the audio context', error));
    }

    /**
     * Start the emitter by connecting the audio graph.
     *
     * @returns {void}
     */
    start(): void {
        this._connectAudioGraph();
    }

    /**
     * Stops the emitter by disconnecting the audio graph.
     *
     * @returns {void}
     */
    stop(): void {
        this._disconnectAudioGraph();
        this._bufferResidue = new Float32Array([]);
    }

    /**
     * Destroy TrackVADEmitter instance (release resources and stop callbacks).
     *
     * @returns {void}
     */
    destroy(): void {
        if (this._destroyed) {
            return;
        }

        this._cleanupResources();
        this._destroyed = true;
    }
}
