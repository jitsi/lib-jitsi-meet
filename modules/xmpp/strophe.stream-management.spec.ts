import { $iq } from 'strophe.js';

import XmppConnection from './XmppConnection';

const DOMAIN = 'example.com';
const FOCUS_JID = `focus.${DOMAIN}`;
const IQ_TIMEOUT = 10000;
const JID = `user@${DOMAIN}/resource`;

// Longer than the longest delay before the first resume attempt, see ResumeTask.
const RESUME_TIME = 5000;

/**
 * The server side of XMPP over WebSocket, with just enough of the login and of XEP-0198 to connect and to resume.
 */
class TestServer {
    /**
     * How long a reply takes to reach the client, in ms.
     */
    latency = 10;

    /**
     * When false nothing gets through in either direction, like on a network which has just been lost.
     */
    online = true;

    /**
     * The IQs received by the server which are not pings.
     */
    receivedIQs: Element[] = [];

    /**
     * How many times the stream has been resumed.
     */
    resumeCount = 0;

    private _authenticated = false;
    private _handledCount = 0;
    private _socket: Nullable<TestWebSocket> = null;

    /**
     * Processes what the client sends.
     */
    private _onElement(element: Element): void {
        switch (element.localName) {
        case 'open':
            this.send(`<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" from="${DOMAIN}" id="1" version="1.0"/>`);
            this.send(`<stream:features xmlns:stream="http://etherx.jabber.org/streams">${this._authenticated
                ? '<bind xmlns="urn:ietf:params:xml:ns:xmpp-bind"/><sm xmlns="urn:xmpp:sm:3"/>'
                : '<mechanisms xmlns="urn:ietf:params:xml:ns:xmpp-sasl"><mechanism>ANONYMOUS</mechanism></mechanisms>'
            }</stream:features>`);
            break;
        case 'auth':
            this._authenticated = true;
            this.send('<success xmlns="urn:ietf:params:xml:ns:xmpp-sasl"/>');
            break;
        case 'enable':
            this._handledCount = 0;
            this.send('<enabled xmlns="urn:xmpp:sm:3" resume="true" id="token"/>');
            break;
        case 'resume':
            this.resumeCount++;
            this.send(`<resumed xmlns="urn:xmpp:sm:3" previd="token" h="${this._handledCount}"/>`);
            break;
        case 'r':
            this.send(`<a xmlns="urn:xmpp:sm:3" h="${this._handledCount}"/>`);
            break;
        case 'iq':
            this._handledCount++;
            this._onIQ(element);
            break;
        }
    }

    /**
     * Answers the IQs which are needed to connect and the pings, the rest is left to the tests.
     */
    private _onIQ(iq: Element): void {
        const id = iq.getAttribute('id');

        if (iq.getElementsByTagName('bind').length) {
            this.send(`<iq xmlns="jabber:client" type="result" id="${id}">`
                + `<bind xmlns="urn:ietf:params:xml:ns:xmpp-bind"><jid>${JID}</jid></bind></iq>`);
        } else if (iq.getElementsByTagName('ping').length) {
            this.reply(iq);
        } else {
            this.receivedIQs.push(iq);
        }
    }

    /**
     * Accepts a new connection.
     */
    accept(socket: TestWebSocket): void {
        this._authenticated = false;
        this._socket = socket;
        setTimeout(() => {
            socket.readyState = WebSocket.OPEN;
            socket.onopen?.();
        }, this.latency);
    }

    /**
     * Closes the connection the way the browser reports a lost network, the next one works.
     */
    drop(): void {
        const socket = this._socket;

        this._socket = null;
        this.online = true;
        socket?.onclose?.({ code: 1006 });
    }

    /**
     * Receives data from the client.
     */
    receive(socket: TestWebSocket, data: string): void {
        if (this.online && socket === this._socket) {
            this._onElement(new DOMParser().parseFromString(data, 'text/xml').documentElement);
        }
    }

    /**
     * Sends a successful reply to an IQ.
     */
    reply(iq: Element): void {
        this.send(`<iq xmlns="jabber:client" type="result" id="${iq.getAttribute('id')}" from="${iq.getAttribute('to')}"/>`);
    }

    /**
     * Sends data to the client.
     */
    send(data: string): void {
        const socket = this._socket;

        setTimeout(() => {
            if (this.online && socket === this._socket) {
                socket?.onmessage?.({ data });
            }
        }, this.latency);
    }
}

/**
 * The client side of the connection to the {@link TestServer}, used by Strophe instead of a WebSocket.
 */
class TestWebSocket {
    onclose: Nullable<(event: { code: number; }) => void> = null;
    onerror: Nullable<() => void> = null;
    onmessage: Nullable<(event: { data: string; }) => void> = null;
    onopen: Nullable<() => void> = null;
    readyState: number = WebSocket.CONNECTING;
    private _server: TestServer;

    /**
     * Opens the connection.
     */
    constructor(server: TestServer) {
        this._server = server;
        server.accept(this);
    }

    /**
     * Closes the connection.
     */
    close(): void {
        this.readyState = WebSocket.CLOSED;
        this.onmessage = null;
    }

    /**
     * Sends data to the server.
     */
    send(data: string): void {
        this._server.receive(this, data);
    }
}

describe('Stream management', () => {
    let connection: XmppConnection;
    let onError: jasmine.Spy;
    let onSuccess: jasmine.Spy;
    let server: TestServer;

    /**
     * Sends an IQ with a timeout, like the ones of a Jingle session.
     */
    function sendIQ(): void {
        connection.sendIQ(
            $iq({ to: FOCUS_JID, type: 'set' }).c('jingle', { xmlns: 'urn:xmpp:jingle:1' }).tree(),
            onSuccess,
            onError,
            IQ_TIMEOUT);

        // Strophe sends the queued stanzas every 100 ms.
        jasmine.clock().tick(100);
    }

    /**
     * Loses the connection and waits until it is resumed.
     */
    function dropAndResume(): void {
        const { resumeCount } = server;

        server.drop();
        jasmine.clock().tick(RESUME_TIME);

        expect(server.resumeCount).toBe(resumeCount + 1);
        expect(connection.connected).toBeTrue();
    }

    beforeEach(() => {
        jasmine.clock().install();
        jasmine.clock().mockDate(new Date(2026, 0, 1));

        server = new TestServer();

        onError = jasmine.createSpy('onError');
        onSuccess = jasmine.createSpy('onSuccess');

        connection = new XmppConnection({
            serviceUrl: `wss://${DOMAIN}/xmpp-websocket`,
            websocketKeepAlive: 0
        });

        // Strophe takes the WebSocket implementation when it is loaded, so the global cannot be replaced here.
        const proto = connection._stropheConn._proto;

        spyOn(proto, '_connect').and.callFake(() => {
            const socket = new TestWebSocket(server);

            proto.socket = socket;
            socket.onopen = () => proto._onOpen();
            socket.onclose = event => proto._onClose(event);
            socket.onmessage = event => proto._onInitialMessage(event);
        });

        connection.connect(DOMAIN, undefined, () => undefined);
        jasmine.clock().tick(1000);

        expect(connection.connected).toBeTrue();
    });

    afterEach(() => {
        connection.disconnect();
        jasmine.clock().tick(RESUME_TIME);
        jasmine.clock().uninstall();
    });

    // The reply to "resume" can arrive before or after Strophe checks its timers, which it does every 100 ms.
    [ 10, 300 ].forEach(latency => {
        describe(`with a latency of ${latency} ms`, () => {
            beforeEach(() => {
                server.latency = latency;
            });

            it('does not time out an IQ which is answered after the stream is resumed', () => {
                sendIQ();
                dropAndResume();
                server.reply(server.receivedIQs[0]);
                jasmine.clock().tick(2 * IQ_TIMEOUT);

                expect(onSuccess).toHaveBeenCalledTimes(1);
                expect(onError).not.toHaveBeenCalled();
            });

            it('times out an IQ which is not answered after the stream is resumed', () => {
                sendIQ();
                dropAndResume();

                expect(onError).not.toHaveBeenCalled();

                jasmine.clock().tick(2 * IQ_TIMEOUT);

                expect(onError).toHaveBeenCalledOnceWith(null);
                expect(onSuccess).not.toHaveBeenCalled();
            });
        });
    });

    it('sends an IQ again if the server did not receive it', () => {
        server.online = false;
        sendIQ();

        expect(server.receivedIQs.length).toBe(0);

        dropAndResume();

        expect(server.receivedIQs.length).toBe(1);

        server.reply(server.receivedIQs[0]);
        jasmine.clock().tick(2 * IQ_TIMEOUT);

        expect(onSuccess).toHaveBeenCalledTimes(1);
        expect(onError).not.toHaveBeenCalled();
    });

    it('does not report success for an IQ which timed out before the connection was lost', () => {
        sendIQ();

        // Strophe starts to use a handler when it receives something after the handler was added.
        server.send('<message xmlns="jabber:client"/>');
        jasmine.clock().tick(100);
        server.online = false;
        jasmine.clock().tick(IQ_TIMEOUT);

        expect(onError).toHaveBeenCalledOnceWith(null);

        dropAndResume();
        server.reply(server.receivedIQs[0]);
        jasmine.clock().tick(2 * IQ_TIMEOUT);

        expect(onSuccess).not.toHaveBeenCalled();
        expect(onError).toHaveBeenCalledTimes(1);
    });

    it('does not time out an IQ after the connection is lost twice', () => {
        sendIQ();
        dropAndResume();
        dropAndResume();
        server.reply(server.receivedIQs[0]);
        jasmine.clock().tick(2 * IQ_TIMEOUT);

        expect(onSuccess).toHaveBeenCalledTimes(1);
        expect(onError).not.toHaveBeenCalled();
    });

    describe('stanza handlers', () => {
        const message = (from: string) => `<message xmlns="jabber:client" from="${from}"><body>text</body></message>`;
        let handler: ReturnType<XmppConnection['addHandler']>;
        let onMessage: jasmine.Spy;

        beforeEach(() => {
            onMessage = jasmine.createSpy('onMessage').and.returnValue(true);
            handler = connection.addHandler(onMessage, null, 'message', null, null, FOCUS_JID);

            server.send(message(FOCUS_JID));
            jasmine.clock().tick(100);

            expect(onMessage).toHaveBeenCalledTimes(1);
            onMessage.calls.reset();
        });

        it('are called once for a stanza after the stream is resumed', () => {
            dropAndResume();
            dropAndResume();
            server.send(message(FOCUS_JID));
            jasmine.clock().tick(100);

            expect(onMessage).toHaveBeenCalledTimes(1);
        });

        it('still match only the sender they were added for', () => {
            dropAndResume();
            server.send(message(`other.${DOMAIN}`));
            jasmine.clock().tick(100);

            expect(onMessage).not.toHaveBeenCalled();
        });

        it('can be deleted after the stream is resumed', () => {
            dropAndResume();
            connection.deleteHandler(handler);
            server.send(message(FOCUS_JID));
            jasmine.clock().tick(100);

            expect(onMessage).not.toHaveBeenCalled();
        });

        it('can be deleted right before the connection is lost', () => {
            connection.deleteHandler(handler);
            dropAndResume();
            server.send(message(FOCUS_JID));
            jasmine.clock().tick(100);

            expect(onMessage).not.toHaveBeenCalled();
        });

        it('can be deleted while the connection is lost', () => {
            server.drop();
            connection.deleteHandler(handler);
            jasmine.clock().tick(RESUME_TIME);

            expect(server.resumeCount).toBe(1);

            server.send(message(FOCUS_JID));
            jasmine.clock().tick(100);

            expect(onMessage).not.toHaveBeenCalled();
        });
    });
});
