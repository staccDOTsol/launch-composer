import { PublicKey, TransactionInstruction } from '@solana/web3.js';
export const PROGRAM_ID: PublicKey;
export const IDL: any;
export const CONSTANTS: Record<string, any>;
export function configPda(): [PublicKey, number];
export function routePda(baseMint: PublicKey): [PublicKey, number];
export function creatorAuthPda(baseMint: PublicKey): [PublicKey, number];
export function devAuthPda(baseMint: PublicKey): [PublicKey, number];
export function graphVaultPda(quoteMint: PublicKey): [PublicKey, number];
export function edgePda(baseMint: PublicKey, quoteMint: PublicKey): [PublicKey, number];
export function randomnessPda(requestKey: PublicKey): [PublicKey, number];
export function decodeAccount(type: string, data: Buffer | Uint8Array): any;
export function encodeInstruction(name: string, args?: any[], accounts?: Array<{pubkey: PublicKey, isSigner?: boolean, isWritable?: boolean}>): TransactionInstruction;
export function buildInstruction(name: string, params: Record<string, any>): TransactionInstruction;
export class LaunchComposerClient { constructor(connection: any, programId?: PublicKey); decodeAccount(type: string, data: Buffer): any; instruction(name: string, params: any): TransactionInstruction; }
