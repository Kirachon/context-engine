export class Outbox {
  displayLabel() {
    return 'pending dispatch';
  }
}

export class Archive {
  displayLabel() {
    return 'archived receipt';
  }
}

export function describeLast(order) {
  return order.displayLabel();
}
