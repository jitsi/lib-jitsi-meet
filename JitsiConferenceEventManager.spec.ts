import { EventEmitter } from 'events';

import JitsiConferenceEventManager from './JitsiConferenceEventManager';
import { XMPPEvents } from './service/xmpp/XMPPEvents';

describe('JitsiConferenceEventManager room metadata services', () => {
    let chatRoom: any;
    let onReceiveStunAndTurnCredentials: jasmine.Spy;

    beforeEach(() => {
        onReceiveStunAndTurnCredentials = jasmine.createSpy('onReceiveStunAndTurnCredentials');
        chatRoom = new EventEmitter();
        chatRoom.setParticipantPropertyListener = () => undefined;
        chatRoom.xmpp = { connection: { jingle: { onReceiveStunAndTurnCredentials } } };

        const fields: any = {
            eventEmitter: new EventEmitter(),
            room: chatRoom
        };

        // Only the room metadata listener matters here, so every other conference method is a no-op.
        const conference = new Proxy(fields, {
            get: (target, prop) => (prop in target ? target[prop] : () => undefined)
        });

        new JitsiConferenceEventManager(conference).setupChatRoomListeners();
    });

    it('uses a non-empty services list', () => {
        const metadata = { services: [ { host: 'stun.example.com', port: 3478, type: 'stun' } ] };

        chatRoom.emit(XMPPEvents.ROOM_METADATA_UPDATED, metadata);

        expect(onReceiveStunAndTurnCredentials).toHaveBeenCalledWith(metadata);
    });

    it('ignores an empty services list sent as an object', () => {
        chatRoom.emit(XMPPEvents.ROOM_METADATA_UPDATED, { services: {} });

        expect(onReceiveStunAndTurnCredentials).not.toHaveBeenCalled();
    });

    it('ignores an empty services array', () => {
        chatRoom.emit(XMPPEvents.ROOM_METADATA_UPDATED, { services: [] });

        expect(onReceiveStunAndTurnCredentials).not.toHaveBeenCalled();
    });

    it('ignores metadata without services', () => {
        chatRoom.emit(XMPPEvents.ROOM_METADATA_UPDATED, {});

        expect(onReceiveStunAndTurnCredentials).not.toHaveBeenCalled();
    });
});
