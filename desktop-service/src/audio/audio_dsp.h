#pragma once

#include <cstdint>
#include <vector>
#include <cmath>
#include <algorithm>
#include <atomic>
#include <mutex>
#include <chrono>

namespace boulecam {

/**
 * 2nd-order Butterworth Biquad Filter (Robert Bristow-Johnson Audio EQ Cookbook)
 * Direct Form II Transposed for numerical precision and zero phase-delay transients.
 */
class BiquadFilter {
public:
    BiquadFilter() = default;

    void ConfigureHighPass(float sampleRate, float cutoffHz, float q = 0.7071f) {
        if (sampleRate <= 0.0f || cutoffHz <= 0.0f) return;
        cutoffHz = std::clamp(cutoffHz, 20.0f, sampleRate * 0.45f);

        const float pi = 3.14159265358979323846f;
        float w0 = 2.0f * pi * (cutoffHz / sampleRate);
        float cosW0 = std::cos(w0);
        float sinW0 = std::sin(w0);
        float alpha = sinW0 / (2.0f * q);

        float a0 = 1.0f + alpha;
        m_b0 = ((1.0f + cosW0) / 2.0f) / a0;
        m_b1 = (-(1.0f + cosW0)) / a0;
        m_b2 = ((1.0f + cosW0) / 2.0f) / a0;
        m_a1 = (-2.0f * cosW0) / a0;
        m_a2 = (1.0f - alpha) / a0;
        Reset();
    }

    void ConfigurePeakingEQ(float sampleRate, float centerHz, float gainDb, float q = 0.8f) {
        if (sampleRate <= 0.0f || centerHz <= 0.0f) return;
        centerHz = std::clamp(centerHz, 20.0f, sampleRate * 0.45f);

        const float pi = 3.14159265358979323846f;
        float A = std::pow(10.0f, gainDb / 40.0f);
        float w0 = 2.0f * pi * (centerHz / sampleRate);
        float cosW0 = std::cos(w0);
        float sinW0 = std::sin(w0);
        float alpha = sinW0 / (2.0f * q);

        float a0 = 1.0f + alpha / A;
        m_b0 = (1.0f + alpha * A) / a0;
        m_b1 = (-2.0f * cosW0) / a0;
        m_b2 = (1.0f - alpha * A) / a0;
        m_a1 = (-2.0f * cosW0) / a0;
        m_a2 = (1.0f - alpha / A) / a0;
        Reset();
    }

    void Reset() {
        m_s1 = 0.0f;
        m_s2 = 0.0f;
    }

    inline float Process(float in) {
        float out = m_b0 * in + m_s1;
        m_s1 = m_b1 * in - m_a1 * out + m_s2;
        m_s2 = m_b2 * in - m_a2 * out;
        return out;
    }

private:
    float m_b0 = 1.0f;
    float m_b1 = 0.0f;
    float m_b2 = 0.0f;
    float m_a1 = 0.0f;
    float m_a2 = 0.0f;
    float m_s1 = 0.0f;
    float m_s2 = 0.0f;
};

/**
 * Real-Time Clock Drift Compensator (Elastic Time-Stretching via Zero-Crossing Micro-Resampling)
 * 
 * Prevents A/V desynchronization and buffer overflow/underflow over multi-hour live streams
 * caused by differences between the mobile mic hardware clock
 * and the PC playback / DirectShow / OBS audio clock.
 * 
 * Corrections are performed 100% inaudibly by inserting or dropping single samples at low-energy
 * zero-crossings with linear interpolation, preserving pitch, phase, and 48 kHz studio fidelity.
 */
class ClockDriftCompensator {
public:
    ClockDriftCompensator() = default;

    void Reset();

    /**
     * Compensate clock drift by dynamically micro-adjusting pcmBytes when necessary.
     */
    void Process(std::vector<uint8_t>& pcmBytes, uint32_t sampleRate, uint16_t channels);

    double GetSmoothedDriftMs() const { return m_smoothedDriftMs.load(); }
    uint64_t GetCorrectionsCount() const { return m_correctionsCount.load(); }

private:
    bool m_initialized = false;
    std::chrono::steady_clock::time_point m_startTime{};
    uint64_t m_totalFramesReceived = 0;
    std::atomic<double> m_smoothedDriftMs{0.0};
    std::atomic<uint64_t> m_correctionsCount{0};
    std::chrono::steady_clock::time_point m_lastCorrectionTime{};
};

/**
 * Dedicated Audio DSP Processor
 * - Modo Principal: Flat response (unfiltered), full dynamic spectrum.
 * - Modo Ambiente: High-Pass Filter (Low-Cut a 80 Hz) para eliminar
 *   retumbos de sala, vibraciones y ruidos mecánicos de suelo sin afectar el cuerpo sonoro.
 * - Clock Drift Compensation integrado para sincronía de audio permanente.
 */
class AudioDspProcessor {
public:
    AudioDspProcessor();
    ~AudioDspProcessor() = default;

    void SetAmbientMode(bool ambient);
    bool IsAmbientMode() const { return m_isAmbient.load(); }

    void SetUserGainDb(float gainDb) { m_userGainDb.store(std::clamp(gainDb, -40.0f, 20.0f)); }
    float GetUserGainDb() const { return m_userGainDb.load(); }

    void ResetClockDrift() { m_driftCompensator.Reset(); }
    double GetClockDriftMs() const { return m_driftCompensator.GetSmoothedDriftMs(); }

    // In-place processing (fixed buffer size)
    void ProcessPcm16(int16_t* samples, size_t sampleCount, uint32_t sampleRate, uint16_t channels);

    // Vector-based processing with dynamic Clock Drift Compensation + HPF + Gain
    void ProcessPcm16(std::vector<uint8_t>& pcmBuffer, uint32_t sampleRate, uint16_t channels);

private:
    std::atomic<bool> m_isAmbient{true};
    std::atomic<float> m_userGainDb{0.0f};

    std::mutex m_filterMutex;
    uint32_t m_configuredSampleRate = 0;
    BiquadFilter m_hpfL;
    BiquadFilter m_hpfR;
    BiquadFilter m_presenceL;
    BiquadFilter m_presenceR;
    ClockDriftCompensator m_driftCompensator;
};

} // namespace boulecam
