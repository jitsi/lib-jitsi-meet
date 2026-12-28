import JitsiConference from '../../JitsiConference';
import { JitsiConferenceEvents } from '../../JitsiConferenceEvents';
import Listenable from '../util/Listenable';

import TrackVADEmitter from './TrackVADEmitter';
import VADAudioAnalyser, { IVADProcessor } from './VADAudioAnalyser';
import VADNoiseDetection from './VADNoiseDetection';
import VADTalkMutedDetection from './VADTalkMutedDetection';

describe('VADAudioAnalyser', () => {
    let analyser: VADAudioAnalyser;
    let conference: JitsiConference;
    let vadEmitter: jasmine.SpyObj<TrackVADEmitter>;

    /**
     * Emits a conference event for a local audio track and waits for the analyser to handle it.
     *
     * @param {string} event - The conference event.
     * @param {boolean} muted - Whether the track is muted.
     * @returns {Promise<void>}
     */
    async function emitTrackEvent(event: string, muted: boolean) {
        conference.eventEmitter.emit(event, {
            getDeviceId: () => 'mic',
            getTrackLabel: () => 'mic',
            isLocalAudioTrack: () => true,
            isMuted: () => muted
        });

        // Let the promise chain of the analyser finish.
        await new Promise(resolve => setTimeout(resolve));
    }

    /**
     * Whether the VAD emitter, which runs the VAD processor on every audio frame, is running.
     *
     * @returns {boolean}
     */
    function isEmitterRunning() {
        return vadEmitter.start.calls.count() > vadEmitter.stop.calls.count();
    }

    beforeEach(() => {
        const vadProcessor: IVADProcessor = {
            calculateAudioFrameVAD: () => 0,
            getRequiredPCMFrequency: () => 44100,
            getSampleLength: () => 480
        };

        // The analyser only listens for the events of the conference.
        conference = new Listenable() as JitsiConference;
        vadEmitter = jasmine.createSpyObj('TrackVADEmitter', [ 'destroy', 'on', 'removeListener', 'start', 'stop' ]);
        spyOn(TrackVADEmitter, 'create').and.returnValue(Promise.resolve(vadEmitter));
        analyser = new VADAudioAnalyser(conference, () => vadProcessor);
    });

    // The services in the order JitsiConference adds them. Talk while muted needs the scores while the microphone is
    // muted, noisy mic detection while it is not. The emitter should run after joining and after toggling mute:
    for (const { muted, name, running, services } of [
        { muted: true, name: 'noisy mic detection', running: [ false, true ], services: [ VADNoiseDetection ] },
        { muted: false, name: 'noisy mic detection', running: [ true, false ], services: [ VADNoiseDetection ] },
        { muted: true, name: 'talk while muted', running: [ true, false ], services: [ VADTalkMutedDetection ] },
        { muted: false, name: 'talk while muted', running: [ false, true ], services: [ VADTalkMutedDetection ] },
        { muted: true, name: 'both', running: [ true, true ], services: [ VADTalkMutedDetection, VADNoiseDetection ] },
        { muted: false, name: 'both', running: [ true, true ], services: [ VADTalkMutedDetection, VADNoiseDetection ] }
    ]) {
        it(`runs the VAD emitter only while needed, with ${name}, joining ${muted ? 'muted' : 'unmuted'}`, async () => {
            services.forEach(Service => analyser.addVADDetectionService(new Service()));

            await emitTrackEvent(JitsiConferenceEvents.TRACK_ADDED, muted);
            expect(isEmitterRunning()).toBe(running[0]);

            await emitTrackEvent(JitsiConferenceEvents.TRACK_MUTE_CHANGED, !muted);
            expect(isEmitterRunning()).toBe(running[1]);
        });
    }
});
