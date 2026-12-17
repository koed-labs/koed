import { ratings, delivery } from "./comparison.mjs";

const describe = (value) =>
  value === null
    ? "Skipped"
    : value === true
      ? "Yes"
      : value === false
        ? "No"
        : value;

export async function questionnaire(data, ask, save, show = console.log) {
  async function choose(question, options) {
    for (;;) {
      const answer = (await ask(question)).trim().toLowerCase();
      if (Object.hasOwn(options, answer)) return options[answer];
      show("Please use one of the listed options.");
    }
  }
  const yes = (question) =>
    choose(question + " [yes/no, Enter to skip] ", {
      y: true,
      yes: true,
      n: false,
      no: false,
      "": null
    });
  function numbered(question, labels, values) {
    show(labels.map((label, i) => i + 1 + " " + label).join("   "));
    return choose(question + " [1–" + labels.length + ", Enter to skip] ", {
      "": null,
      ...Object.fromEntries(values.map((value, i) => [i + 1, value]))
    });
  }
  async function confirm(summary) {
    show(summary);
    return choose("Enter to save or E to change your answers: ", {
      "": true,
      e: false
    });
  }

  if (data.cards.every((card) => card.rating !== undefined)) return;
  show("Your answers stay on this device. Nothing will be applied to Koed.");
  if (data.hasBaseline === undefined) {
    let answer;
    do {
      answer = await yes(
        "Before seeing any suggestions, did you write a private list of repeated requests or frustrations?"
      );
    } while (!(await confirm("Prepared a list · " + describe(answer))));
    data.hasBaseline = answer;
    save();
  }

  for (const [i, card] of data.cards.entries()) {
    if (card.rating !== undefined) continue;
    show(
      "\n" +
        (i + 1) +
        " / " +
        data.cards.length +
        "    " +
        card.title +
        "\n" +
        card.proposal
    );
    for (;;) {
      const rating = await numbered(
        "Rate this suggestion",
        ratings,
        ratings.map((_, i) => i)
      );
      if (rating === null) break;
      const adopt = await yes(
        "Would you save this as a preference for future work?"
      );
      const comfortable = await yes(
        "Would you welcome Koed suggesting this without being asked?"
      );
      const preferred = await numbered(
        "How would you prefer to receive it?",
        Object.values(delivery),
        Object.keys(delivery)
      );
      const baseline =
        data.hasBaseline === true
          ? await yes("Was this idea on the list you wrote before the study?")
          : null;
      const summary = [
        ratings[rating],
        "Would save · " + describe(adopt),
        "Welcome proactive suggestions · " + describe(comfortable),
        "Delivery · " + (delivery[preferred] ?? "Skipped")
      ];
      if (data.hasBaseline === true)
        summary.push("On your list · " + describe(baseline));
      if (!(await confirm(summary.join("\n")))) continue;
      Object.assign(card, { rating, adopt, comfortable, preferred, baseline });
      save();
      break;
    }
  }
}
