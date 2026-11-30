import AppKit
import Foundation

@MainActor
final class AmbientSound: NSObject, NSSoundDelegate {
    enum Cue: String, CaseIterable {
        case open
    }

    private var cache: [Cue: Data] = [:]
    private var activeSounds: [NSSound] = []

    func play(_ cue: Cue) {
        let data = wavData(for: cue)
        guard let sound = NSSound(data: data) else { return }
        sound.delegate = self
        activeSounds.append(sound)
        if !sound.play() {
            activeSounds.removeAll { $0 === sound }
        }
    }

    func sound(_ sound: NSSound, didFinishPlaying flag: Bool) {
        activeSounds.removeAll { $0 === sound }
    }

    private func wavData(for cue: Cue) -> Data {
        if let existing = cache[cue] {
            return existing
        }
        let generated = Self.wavData(for: cue)
        cache[cue] = generated
        return generated
    }

    static func wavData(for cue: Cue) -> Data {
        switch cue {
        case .open:
            return synthesizeOpen()
        }
    }

    // MARK: - Procedural Warm Chime Synthesis (44.1 kHz, 16-bit stereo PCM)

    private static let sampleRate = 44100.0

    private struct Note {
        let freq: Double
        let start: Double
        let decay: Double
        let attack: Double
        let amp: Double
        let pan: Double // -1.0 (left) .. +1.0 (right)
        let h2: Double
        let h3: Double
    }

    private static func synthesizeOpen() -> Data {
        // Deep, slow D major 9 felt-chime bloom (~4.8s) in low register
        let duration = 4.8
        let total = Int(sampleRate * duration)
        var left = [Double](repeating: 0.0, count: total)
        var right = [Double](repeating: 0.0, count: total)

        let notes: [Note] = [
            Note(freq: 146.83, start: 0.00, decay: 3.00, attack: 0.070, amp: 0.145, pan: -0.26, h2: 0.26, h3: 0.05), // D3
            Note(freq: 220.00, start: 0.52, decay: 2.85, attack: 0.075, amp: 0.125, pan: -0.09, h2: 0.22, h3: 0.04), // A3
            Note(freq: 329.63, start: 1.08, decay: 2.70, attack: 0.085, amp: 0.105, pan: 0.10, h2: 0.16, h3: 0.03),  // E4
            Note(freq: 369.99, start: 1.68, decay: 2.55, attack: 0.095, amp: 0.095, pan: 0.26, h2: 0.14, h3: 0.02),  // F#4
        ]

        for n in notes {
            addChime(n, intoLeft: &left, right: &right)
        }

        // Whisper-quiet warm sub pad underneath (D2 + A2)
        for i in 0..<total {
            let t = Double(i) / sampleRate
            let env: Double
            if t < 1.65 {
                env = 0.5 * (1.0 - cos(.pi * t / 1.65))
            } else {
                let u = min(1.0, (t - 1.65) / (duration - 1.65))
                env = 0.5 * (1.0 + cos(.pi * u))
            }
            let drone = (sin(2.0 * .pi * 73.42 * t) * 0.35 + sin(2.0 * .pi * 110.00 * t) * 0.65) * 0.042 * env
            left[i] += drone
            right[i] += drone
        }

        return encodeStereoWAV(left: &left, right: &right)
    }

    private static func addChime(_ n: Note, intoLeft left: inout [Double], right: inout [Double]) {
        let startSample = Int(n.start * sampleRate)
        guard startSample < left.count else { return }

        // Equal-power stereo pan
        let angle = (n.pan + 1.0) * (.pi / 4.0)
        let lGain = cos(angle)
        let rGain = sin(angle)

        for i in startSample..<left.count {
            let localT = Double(i - startSample) / sampleRate
            let attackEnv = localT < n.attack ? 0.5 * (1.0 - cos(.pi * localT / n.attack)) : 1.0
            let decayEnv = exp(-localT / n.decay)
            let env = attackEnv * decayEnv

            let w1 = sin(2.0 * .pi * n.freq * localT)
            let w2 = n.h2 > 0 ? sin(2.0 * .pi * (n.freq * 2.0) * localT) * n.h2 * exp(-localT / (n.decay * 0.55)) : 0.0
            let w3 = n.h3 > 0 ? sin(2.0 * .pi * (n.freq * 3.0) * localT) * n.h3 * exp(-localT / (n.decay * 0.35)) : 0.0
            let s = (w1 + w2 + w3) * n.amp * env

            left[i] += s * lGain
            right[i] += s * rGain
        }
    }

    private static func encodeStereoWAV(left: inout [Double], right: inout [Double]) -> Data {
        let count = left.count
        let fadeSamples = min(count, Int(sampleRate * 0.08))
        if fadeSamples > 0 {
            let start = count - fadeSamples
            for idx in 0..<fadeSamples {
                let u = Double(idx) / Double(fadeSamples)
                let fade = 0.5 * (1.0 + cos(.pi * u))
                left[start + idx] *= fade
                right[start + idx] *= fade
            }
        }

        let pcmBytes = count * 4
        var data = Data()
        data.reserveCapacity(44 + pcmBytes)

        func appendU32(_ v: UInt32) {
            var le = v.littleEndian
            withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
        }
        func appendU16(_ v: UInt16) {
            var le = v.littleEndian
            withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
        }
        func appendI16(_ v: Int16) {
            var le = v.littleEndian
            withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
        }

        data.append(contentsOf: "RIFF".utf8)
        appendU32(UInt32(36 + pcmBytes))
        data.append(contentsOf: "WAVE".utf8)
        data.append(contentsOf: "fmt ".utf8)
        appendU32(16)
        appendU16(1)
        appendU16(2)
        appendU32(UInt32(sampleRate))
        appendU32(UInt32(sampleRate) * 4)
        appendU16(4)
        appendU16(16)
        data.append(contentsOf: "data".utf8)
        appendU32(UInt32(pcmBytes))

        for i in 0..<count {
            let lClamped = max(-0.98, min(0.98, left[i]))
            let rClamped = max(-0.98, min(0.98, right[i]))
            appendI16(Int16((lClamped * 32767.0).rounded()))
            appendI16(Int16((rClamped * 32767.0).rounded()))
        }

        return data
    }
}
