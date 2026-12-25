import RTC from '../RTC/RTC';

import { DetectionEvents } from './DetectionEvents';
import TrackVADEmitter, { PCM_PROCESSOR_NAME, PCM_PROCESSOR_SOURCE } from './TrackVADEmitter';

/**
 * Loads the PCM capture processor the way the audio worklet does, with a fake {@code AudioWorkletProcessor}.
 *
 * @returns {Function} The processor class.
 */
function loadPCMCaptureProcessor() {
    let processorClass;

    /**
     * Stands for the base class of the audio worklet, records what the processor posts.
     */
    class FakeAudioWorkletProcessor {
        port = {
            onmessage: undefined,
            posted: [] as number[][],
            postMessage(buffer: Float32Array) {
                // The worklet clones the buffer, which the processor then reuses.
                this.posted.push(Array.from(buffer));
            }
        };
    }

    // eslint-disable-next-line no-new-func
    new Function('AudioWorkletProcessor', 'registerProcessor', PCM_PROCESSOR_SOURCE)(
        FakeAudioWorkletProcessor,
        (name: string, ctor: Function) => {
            expect(name).toBe(PCM_PROCESSOR_NAME);
            processorClass = ctor;
        });

    return processorClass;
}

/**
 * Creates the render quanta of a mono input, numbering the samples from the given one.
 *
 * @param {number} count - The number of render quanta.
 * @param {number} first - The value of the first sample.
 * @returns {Array<Float32Array>}
 */
function renderQuanta(count: number, first: number): Float32Array[] {
    return Array.from({ length: count }, (_, quantum) =>
        Float32Array.from({ length: 128 }, (__, i) => first + (quantum * 128) + i));
}

/**
 * Creates numbered samples.
 *
 * @param {number} first - The first value.
 * @param {number} count - The number of samples.
 * @returns {Array<number>}
 */
function range(first: number, count: number): number[] {
    return Array.from({ length: count }, (_, i) => first + i);
}

describe('TrackVADEmitter', () => {
    describe('PCM capture processor', () => {
        it('posts full buffers of the requested size, across render quanta', () => {
            const PCMCaptureProcessor = loadPCMCaptureProcessor();
            const processor = new PCMCaptureProcessor({ processorOptions: { bufferSize: 300 } });

            for (const samples of renderQuanta(5, 0)) {
                expect(processor.process([ [ samples ] ])).toBe(true);
            }

            expect(processor.port.posted).toEqual([ range(0, 300), range(300, 300) ]);
        });

        it('drops the samples it collected when told to', () => {
            const PCMCaptureProcessor = loadPCMCaptureProcessor();
            const processor = new PCMCaptureProcessor({ processorOptions: { bufferSize: 300 } });

            renderQuanta(2, 0).forEach(samples => processor.process([ [ samples ] ]));
            processor.port.onmessage({ data: 'reset' });
            renderQuanta(3, 1000).forEach(samples => processor.process([ [ samples ] ]));

            expect(processor.port.posted).toEqual([ range(1000, 300) ]);
        });

        it('keeps running while it has no input', () => {
            const PCMCaptureProcessor = loadPCMCaptureProcessor();
            const processor = new PCMCaptureProcessor({ processorOptions: { bufferSize: 300 } });

            expect(processor.process([ [] ])).toBe(true);
            expect(processor.port.posted).toEqual([]);
        });
    });

    describe('with a fake audio context', () => {
        let context;
        let emitter: TrackVADEmitter;
        let events;
        let scriptProcessorNode;
        let source;
        let track;
        let vadProcessor;
        let workletNode;

        /**
         * Creates the emitter and sets up its audio graph.
         *
         * @returns {Promise<void>}
         */
        async function createEmitter() {
            emitter = new TrackVADEmitter(4096, vadProcessor, track);
            emitter.on(DetectionEvents.VAD_SCORE_PUBLISHED, event => events.push(event));

            await (emitter as any)._initializeAudioContext();
        }

        beforeEach(() => {
            events = [];
            source = jasmine.createSpyObj('MediaStreamAudioSourceNode', [ 'connect', 'disconnect' ]);
            scriptProcessorNode = jasmine.createSpyObj('ScriptProcessorNode', [ 'connect', 'disconnect' ]);
            workletNode = jasmine.createSpyObj('AudioWorkletNode', [ 'connect', 'disconnect' ]);
            workletNode.port = jasmine.createSpyObj('MessagePort', [ 'postMessage' ]);
            context = {
                audioWorklet: jasmine.createSpyObj('AudioWorklet', { addModule: Promise.resolve() }),
                close: jasmine.createSpy('close').and.returnValue(Promise.resolve()),
                createMediaStreamSource: jasmine.createSpy('createMediaStreamSource').and.returnValue(source),
                createScriptProcessor: jasmine.createSpy('createScriptProcessor').and.returnValue(scriptProcessorNode),
                destination: {}
            };
            track = {
                getDeviceId: () => 'mic',
                stopStream: jasmine.createSpy('stopStream'),
                stream: {}
            };
            vadProcessor = {
                calculateAudioFrameVAD: jasmine.createSpy('calculateAudioFrameVAD').and.returnValue(0.9),
                getRequiredPCMFrequency: () => 44100,
                getSampleLength: () => 480
            };

            spyOn(window, 'AudioContext').and.returnValue(context);
            spyOn(window, 'AudioWorkletNode').and.returnValue(workletNode);
        });

        it('hands the PCM over with an audio worklet', async () => {
            await createEmitter();

            expect(context.audioWorklet.addModule).toHaveBeenCalledWith(jasmine.stringMatching(/^blob:/));
            expect(window.AudioWorkletNode).toHaveBeenCalledWith(context, PCM_PROCESSOR_NAME, jasmine.objectContaining({
                channelCount: 1,
                channelCountMode: 'explicit',
                processorOptions: { bufferSize: 4096 }
            }));
            expect(context.createScriptProcessor).not.toHaveBeenCalled();

            emitter.start();

            expect(source.connect).toHaveBeenCalledWith(workletNode);
            expect(workletNode.connect).toHaveBeenCalledWith(context.destination);

            workletNode.port.onmessage({ data: new Float32Array(1000).fill(0.5) });
            workletNode.port.onmessage({ data: new Float32Array(1000).fill(0.5) });

            // 1000 samples make two frames of 480, the next 1000 and the 40 left two more, with 80 left.
            expect(vadProcessor.calculateAudioFrameVAD).toHaveBeenCalledTimes(4);
            expect(events.length).toBe(4);
            expect(events[0]).toEqual(jasmine.objectContaining({
                deviceId: 'mic',
                score: 0.9
            }));
            expect(events[0].pcmData.length).toBe(480);
        });

        it('falls back to a ScriptProcessorNode when the worklet cannot be loaded', async () => {
            context.audioWorklet.addModule.and.returnValue(Promise.reject(new Error('Refused by the CSP')));

            await createEmitter();

            expect(context.createScriptProcessor).toHaveBeenCalledWith(4096, 1, 1);

            emitter.start();

            expect(source.connect).toHaveBeenCalledWith(scriptProcessorNode);

            scriptProcessorNode.onaudioprocess({
                inputBuffer: {
                    getChannelData: () => new Float32Array(1000).fill(0.5)
                }
            });

            expect(events.length).toBe(2);
        });

        it('stops handing over PCM once stopped, and releases the track and the context when destroyed', async () => {
            await createEmitter();
            emitter.start();
            emitter.stop();

            expect(workletNode.port.onmessage).toBeNull();
            expect(workletNode.port.postMessage).toHaveBeenCalledWith('reset');
            expect(workletNode.disconnect).toHaveBeenCalled();
            expect(source.disconnect).toHaveBeenCalled();

            emitter.destroy();

            expect(track.stopStream).toHaveBeenCalled();
            expect(context.close).toHaveBeenCalled();
        });

        it('releases the track and the context when the audio graph cannot be set up', async () => {
            const error = new Error('No audio in the stream');

            spyOn(RTC, 'obtainAudioAndVideoPermissions').and.returnValue(Promise.resolve([ track ]));
            context.createMediaStreamSource.and.throwError(error);

            await expectAsync(TrackVADEmitter.create('mic', 4096, vadProcessor)).toBeRejectedWith(error);

            expect(track.stopStream).toHaveBeenCalledTimes(1);
            expect(context.close).toHaveBeenCalledTimes(1);
        });
    });
});
