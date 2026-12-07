import Foundation
import Network
import UIKit

struct NativeTunnelServiceError: Error {
    let code: String
    let message: String
}

/// Loopback listeners for forwarded ports of a remote server, and the byte streams of their connections.
final class NativeTunnelService {
    private static let maximumListeners = 32
    private static let maximumStreams = 256
    private static let maximumWaitingClients = 64
    private static let chunkLength = 64 * 1024

    private final class Once { var settled = false }
    private final class Listener {
        let id = UUID().uuidString
        var listener: NWListener
        var port: UInt16?
        var fallback: Bool
        var rebindAttempts = 0
        var probing = false
        var clients: [String] = []
        var ready: ((Result<(id: String, port: UInt16), NativeTunnelServiceError>) -> Void)?
        var waiter: ((Result<String, NativeTunnelServiceError>) -> Void)?
        init(listener: NWListener, fallback: Bool) {
            self.listener = listener; self.fallback = fallback
        }
    }

    private let queue = DispatchQueue(label: "dev.codipad.tunnel", qos: .userInitiated)
    private let queueKey = DispatchSpecificKey<Void>()
    private var listeners: [String: Listener] = [:]
    private var streams: [String: NWConnection] = [:]
    private var foregroundObserver: NSObjectProtocol?

    init() {
        queue.setSpecific(key: queueKey, value: ())
        foregroundObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.willEnterForegroundNotification, object: nil, queue: nil
        ) { [weak self] _ in self?.revalidate() }
    }

    /// Listens on the requested loopback port, or on any free one when that port is taken on this device.
    func listen(port: UInt16, completion: @escaping (Result<(id: String, port: UInt16), NativeTunnelServiceError>) -> Void) {
        queue.async { [self] in
            guard listeners.count < Self.maximumListeners else {
                completion(.failure(.init(code: "Unavailable", message: "forwarded port limit reached")))
                return
            }
            let requested = try? Self.makeListener(port: port)
            var spare: NWListener?
            if requested == nil, port != 0 { spare = try? Self.makeListener(port: 0) }
            guard let listener = requested ?? spare else {
                completion(.failure(.init(code: "Unavailable", message: "cannot create a loopback listener")))
                return
            }
            let entry = Listener(listener: listener, fallback: requested != nil && port != 0)
            entry.ready = completion
            listeners[entry.id] = entry
            attach(listener, to: entry)
        }
    }

    private static func makeListener(port: UInt16) throws -> NWListener {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port) ?? .any)
        return try NWListener(using: parameters)
    }

    private func attach(_ listener: NWListener, to entry: Listener) {
        let id = entry.id
        listener.stateUpdateHandler = { [weak self, weak entry, weak listener] state in
            guard let self, let entry, let listener, self.listeners[id] === entry, entry.listener === listener else { return }
            switch state {
            case .ready:
                entry.rebindAttempts = 0
                // A rebound listener keeps the port its tunnel already announced.
                guard entry.port == nil else { return }
                guard let port = listener.port?.rawValue, port != 0 else { self.bindFailed(entry); return }
                entry.port = port
                let ready = entry.ready; entry.ready = nil
                ready?(.success((id: id, port: port)))
            case .failed:
                if entry.port != nil { self.rebind(entry) } else { self.bindFailed(entry) }
            case .waiting:
                if entry.port == nil { self.bindFailed(entry) }
            default: break
            }
        }
        listener.newConnectionHandler = { [weak self, weak entry, weak listener] connection in
            guard let self, let entry, let listener, self.listeners[id] === entry, entry.listener === listener else { connection.cancel(); return }
            self.admit(connection, entry: entry)
        }
        listener.start(queue: queue)
        guard entry.port == nil else { return }
        queue.asyncAfter(deadline: .now() + 5) { [weak self, weak entry, weak listener] in
            guard let self, let entry, let listener, self.listeners[id] === entry, entry.listener === listener, entry.port == nil else { return }
            self.bindFailed(entry)
        }
    }

    private func detach(_ listener: NWListener) {
        listener.stateUpdateHandler = nil
        listener.newConnectionHandler = nil
        listener.cancel()
    }

    private func bindFailed(_ entry: Listener) {
        detach(entry.listener)
        guard entry.fallback, let listener = try? Self.makeListener(port: 0) else {
            remove(entry, message: "cannot listen on a loopback port")
            return
        }
        entry.fallback = false
        entry.listener = listener
        attach(listener, to: entry)
    }

    /// iOS reclaims listening sockets while the app is suspended. Bind the forwarded port again.
    private func rebind(_ entry: Listener) {
        guard listeners[entry.id] === entry, let port = entry.port else { return }
        detach(entry.listener)
        // After this many failures, wait for the next foreground activation to try again.
        guard entry.rebindAttempts < 8 else { return }
        let delay = entry.rebindAttempts == 0 ? 0 : min(0.25 * Double(1 << (entry.rebindAttempts - 1)), 4)
        entry.rebindAttempts += 1
        queue.asyncAfter(deadline: .now() + delay) { [weak self, weak entry] in
            guard let self, let entry, self.listeners[entry.id] === entry else { return }
            do {
                let listener = try Self.makeListener(port: port)
                entry.listener = listener
                self.attach(listener, to: entry)
            } catch { self.rebind(entry) }
        }
    }

    func revalidate() {
        queue.async { [self] in
            for entry in listeners.values where !entry.probing {
                guard let port = entry.port else { continue }
                entry.probing = true
                NativeLoopbackProbe.check(port: port, queue: queue) { [weak self, weak entry] healthy in
                    guard let self, let entry else { return }
                    entry.probing = false
                    if !healthy, self.listeners[entry.id] === entry { entry.rebindAttempts = 0; self.rebind(entry) }
                }
            }
        }
    }

    private func admit(_ connection: NWConnection, entry: Listener) {
        guard streams.count < Self.maximumStreams,
              entry.waiter != nil || entry.clients.count < Self.maximumWaitingClients else {
            connection.cancel()
            return
        }
        let id = UUID().uuidString
        streams[id] = connection
        connection.start(queue: queue)
        if let waiter = entry.waiter {
            entry.waiter = nil
            waiter(.success(id))
        } else {
            entry.clients.append(id)
        }
    }

    /// Completes with the next client of a forwarded port, or fails when the port closes.
    func accept(id: String, completion: @escaping (Result<String, NativeTunnelServiceError>) -> Void) {
        queue.async { [self] in
            guard let entry = listeners[id], entry.waiter == nil else {
                completion(.failure(.init(code: "Closed", message: "the forwarded port is closed")))
                return
            }
            if entry.clients.isEmpty { entry.waiter = completion }
            else { completion(.success(entry.clients.removeFirst())) }
        }
    }

    /// Opens a byte stream to the remote server.
    func connect(host: String, port: UInt16, tls: Bool, completion: @escaping (Result<String, NativeTunnelServiceError>) -> Void) {
        queue.async { [self] in
            guard streams.count < Self.maximumStreams, port != 0, let endpoint = NWEndpoint.Port(rawValue: port) else {
                completion(.failure(.init(code: "Unavailable", message: "cannot open a stream to the remote server")))
                return
            }
            let id = UUID().uuidString
            let connection = NWConnection(host: NWEndpoint.Host(host), port: endpoint, using: tls ? .tls : .tcp)
            streams[id] = connection
            let once = Once()
            let settle: (NativeTunnelServiceError?) -> Void = { [weak self, weak connection] failure in
                guard !once.settled else { return }
                once.settled = true
                connection?.stateUpdateHandler = nil
                guard let failure else { completion(.success(id)); return }
                if let self, let connection, self.streams[id] === connection { self.streams.removeValue(forKey: id) }
                connection?.cancel()
                completion(.failure(failure))
            }
            connection.stateUpdateHandler = { state in
                switch state {
                case .ready: settle(nil)
                case .failed, .waiting, .cancelled:
                    settle(NativeTunnelServiceError(code: "Unavailable", message: "cannot reach the remote server"))
                default: break
                }
            }
            connection.start(queue: queue)
            queue.asyncAfter(deadline: .now() + 15) {
                settle(NativeTunnelServiceError(code: "Unavailable", message: "the remote server did not answer"))
            }
        }
    }

    /// Completes with the next bytes of a stream; no bytes mean the peer finished.
    func receive(id: String, completion: @escaping (Result<Data, NativeTunnelServiceError>) -> Void) {
        queue.async { [self] in
            guard let connection = streams[id] else {
                completion(.failure(.init(code: "Closed", message: "the stream is closed")))
                return
            }
            connection.receive(minimumIncompleteLength: 1, maximumLength: Self.chunkLength) { data, _, complete, error in
                if let data, !data.isEmpty { completion(.success(data)) }
                else if error != nil, !complete { completion(.failure(.init(code: "Closed", message: "the stream failed"))) }
                else { completion(.success(Data())) }
            }
        }
    }

    func send(id: String, data: Data, completion: @escaping (NativeTunnelServiceError?) -> Void) {
        queue.async { [self] in
            guard let connection = streams[id] else {
                completion(NativeTunnelServiceError(code: "Closed", message: "the stream is closed"))
                return
            }
            connection.send(content: data, completion: .contentProcessed { error in
                completion(error == nil ? nil : NativeTunnelServiceError(code: "Closed", message: "the stream failed"))
            })
        }
    }

    /// Closes a stream or a forwarded port.
    func close(id: String) {
        queue.async { [self] in
            if let connection = streams.removeValue(forKey: id) { connection.cancel() }
            else if let entry = listeners[id] { remove(entry, message: "the forwarded port is closed") }
        }
    }

    func closeAll() {
        sync {
            for entry in Array(listeners.values) { remove(entry, message: "port forwarding stopped") }
            for connection in streams.values { connection.cancel() }
            streams.removeAll()
        }
    }

    /// A frame may load a forwarded port while its listener lives. Loopback alone grants nothing.
    func allowsNavigation(to url: URL) -> Bool {
        var allowed = false
        sync {
            guard url.scheme == "http", url.host == "127.0.0.1", url.user == nil, url.password == nil,
                  let port = url.port else { return }
            allowed = listeners.values.contains { entry in entry.port.map { Int($0) } == port }
        }
        return allowed
    }

    private func sync(_ body: () -> Void) {
        if DispatchQueue.getSpecific(key: queueKey) != nil { body() }
        else { queue.sync(execute: body) }
    }

    deinit {
        if let foregroundObserver { NotificationCenter.default.removeObserver(foregroundObserver) }
        for entry in listeners.values { entry.listener.cancel() }
        for connection in streams.values { connection.cancel() }
    }

    private func remove(_ entry: Listener, message: String) {
        guard listeners.removeValue(forKey: entry.id) != nil else { return }
        detach(entry.listener)
        for client in entry.clients { streams.removeValue(forKey: client)?.cancel() }
        entry.clients.removeAll()
        let failure = NativeTunnelServiceError(code: "Closed", message: message)
        let ready = entry.ready; entry.ready = nil
        ready?(.failure(failure))
        let waiter = entry.waiter; entry.waiter = nil
        waiter?(.failure(failure))
    }
}
