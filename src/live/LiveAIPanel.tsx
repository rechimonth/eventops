// HITO 38: panel de IA en la UI live.
//
// Cablea `useAIAgents` (hasta ahora sin consumidor) a tres acciones reales:
//   - boundary   -> respuestas diplomáticas para poner límites.
//   - scraper    -> rango de precios de referencia (provisional y honesto).
//   - rsvp-chase -> conteo de RSVP pendientes del evento actual.
//
// Toda la interpretación de la respuesta vive en `./aiPanel` (puro y testeado).
// El panel solo muestra: loading, error por código y badge IA/DEMO/ERROR, así
// un fallo nunca se disfraza de dato real.

import React, { useState } from 'react';
import { Button, Text, TextInput, View } from 'react-native';
import { useAIAgents } from '../hooks/useAIAgents';
import {
  boundaryDisplay,
  rsvpChaseDisplay,
  scraperDisplay,
  type AiDisplay,
} from './aiPanel';
import { useLiveDB } from './LiveProvider';

const inputStyle = {
  borderWidth: 1,
  borderColor: '#334',
  padding: 8,
  marginVertical: 4,
  color: '#E6EDF3',
} as const;

function toneColor(tone: AiDisplay['tone']): string {
  if (tone === 'error') return '#FF6B6B';
  if (tone === 'mock') return '#D29922';
  return '#3FB950';
}

function ResultBlock({ display }: { display: AiDisplay | null }) {
  if (!display) return null;
  const color = toneColor(display.tone);
  return (
    <View style={{ marginTop: 6 }}>
      <Text style={{ fontFamily: 'monospace', color, fontWeight: '700' }}>
        [{display.badge}] {display.title}
      </Text>
      {display.lines.map((line, index) => (
        <Text key={index} style={{ fontFamily: 'monospace', color }}>
          · {line}
        </Text>
      ))}
    </View>
  );
}

export function LiveAIPanel() {
  const { eventId } = useLiveDB();
  const ai = useAIAgents();
  const [boundaryInput, setBoundaryInput] = useState('');
  const [boundaryResult, setBoundaryResult] = useState<AiDisplay | null>(null);
  const [scraperQuery, setScraperQuery] = useState('');
  const [scraperResult, setScraperResult] = useState<AiDisplay | null>(null);
  const [chaseResult, setChaseResult] = useState<AiDisplay | null>(null);

  const runBoundary = async () => {
    setBoundaryResult(boundaryDisplay(await ai.boundary(boundaryInput.trim())));
  };

  const runScraper = async () => {
    setScraperResult(scraperDisplay(await ai.scraper(scraperQuery.trim())));
  };

  const runChase = async () => {
    if (!eventId) return;
    setChaseResult(rsvpChaseDisplay(await ai.rsvpChase(eventId)));
  };

  const busy = ai.loading;

  return (
    <View style={{ marginTop: 16 }}>
      <Text style={{ fontFamily: 'monospace', fontWeight: '700' }}>ASISTENTE IA</Text>
      {busy ? (
        <Text style={{ fontFamily: 'monospace', color: '#8B949E' }}>Consultando…</Text>
      ) : null}

      <Text style={{ fontFamily: 'monospace', marginTop: 8 }}>Poner un límite</Text>
      <TextInput
        placeholder="¿Qué situación querés manejar?"
        value={boundaryInput}
        onChangeText={setBoundaryInput}
        style={inputStyle}
      />
      <Button
        title="Sugerir respuestas"
        onPress={runBoundary}
        disabled={busy || boundaryInput.trim() === ''}
      />
      <ResultBlock display={boundaryResult} />

      <Text style={{ fontFamily: 'monospace', marginTop: 12 }}>Precios de referencia</Text>
      <TextInput
        placeholder="Ej. fotógrafo casamiento Montevideo"
        value={scraperQuery}
        onChangeText={setScraperQuery}
        style={inputStyle}
      />
      <Button
        title="Buscar precios"
        onPress={runScraper}
        disabled={busy || scraperQuery.trim() === ''}
      />
      <ResultBlock display={scraperResult} />

      <Text style={{ fontFamily: 'monospace', marginTop: 12 }}>Perseguir RSVP pendientes</Text>
      <Button
        title="Contar pendientes"
        onPress={runChase}
        disabled={busy || !eventId}
      />
      {!eventId ? (
        <Text style={{ fontFamily: 'monospace', color: '#8B949E' }}>
          Creá un evento para hacer seguimiento de RSVP.
        </Text>
      ) : null}
      <ResultBlock display={chaseResult} />
    </View>
  );
}
