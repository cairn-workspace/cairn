export class ComputerRefusal extends Error {
  readonly delivery: 'not_delivered' | 'unknown';

  constructor(message: string, delivery: 'not_delivered' | 'unknown' = 'not_delivered') {
    super(message);
    this.name = 'ComputerRefusal';
    this.delivery = delivery;
  }
}
