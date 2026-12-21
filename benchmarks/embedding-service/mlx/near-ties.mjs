// Synthetic minimal pairs. Rotate the correct answer's position so that
// document order and producer assignment do not identify the answer.
const examples = [
  [
    "What port did we choose for the preview webhook?",
    [
      "The preview webhook listens on port 4812.",
      "The production webhook listens on port 4813.",
      "The preview dashboard listens on port 4813."
    ]
  ],
  [
    "How long do we retain Atlas audit logs?",
    [
      "Atlas keeps audit records for 90 days.",
      "Atlas keeps debug records for 30 days.",
      "Atlass keeps audit records for 30 days."
    ]
  ],
  [
    "Which package was pinned at 3.10.2?",
    [
      "The CLI uses river-core version 3.10.2.",
      "The CLI uses river-code version 3.10.12.",
      "The CLI uses river-client version 3.1.2."
    ]
  ],
  [
    "Which command previews a transfer without writing anything?",
    [
      "Run transfer --dry-run to list the pending writes.",
      "Run transfer --no-dry-run to apply the pending writes.",
      "Run transfer --verbose to log each write as it happens."
    ]
  ],
  [
    "Where does sync_state save the cursor?",
    [
      "sync_state writes the cursor to state/current.json.",
      "sync_status reads the cursor from state/current.json.",
      "sync_state writes the checkpoint to state/previous.json."
    ]
  ],
  [
    "When is the review for the blue release in London?",
    [
      "Blue release review in London is at 09:30 UTC.",
      "Blue release review in Dublin is at 09:00 UTC.",
      "Green release review in London is at 09:00 UTC."
    ]
  ],
  [
    "Quel café accueille l’équipe de Lyon ?",
    [
      "L’équipe de Lyon se retrouve au Café des Arts.",
      "L’équipe de Lille se retrouve au Café des Arts.",
      "L’équipe de Lyon passe devant le Café des Amis."
    ]
  ],
  [
    "Who handles the Tokyo office key?",
    [
      "東京オフィスの鍵は佐藤さんが管理します。",
      "大阪オフィスの鍵は鈴木さんが管理します。",
      "東京オフィスの予約は鈴木さんが管理します。"
    ]
  ],
  [
    "¿Cuál es el límite de carga en pruebas?",
    [
      "El límite de subida en pruebas es de 12 MB.",
      "El límite de descarga en pruebas es de 21 MB.",
      "El límite de subida en producción es de 21 MB."
    ]
  ],
  [
    "Which team can edit the shared calendar?",
    [
      "Editors can change entries in the shared calendar.",
      "Observers cannot change entries in the shared calendar.",
      "Editors cannot change entries in the private calendar."
    ]
  ],
  [
    "What did we settle on for the retry delay after the March review?",
    [
      "At the March review we changed the retry delay to five seconds.",
      "Before the March review the retry delay was ten seconds.",
      "At the March review we left the connection timeout at ten seconds."
    ]
  ],
  [
    "Which variable limits parallel reads?",
    [
      "MAX_READERS caps concurrent reads.",
      "MAX_READ_RETRIES caps retries after failed reads.",
      "MAX_WRITERS caps concurrent writes."
    ]
  ]
];

export const nearTies = examples.map(([question, answers], i) => {
  const correct = i % answers.length;
  const docs = [...answers];
  docs.splice(correct, 0, docs.shift());
  return { question, docs, correct };
});
