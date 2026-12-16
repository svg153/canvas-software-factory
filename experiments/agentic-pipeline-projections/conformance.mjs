// A separate deterministic check over the DECLARED graph, not the native CEL rule.
// Reachability is bounded by the visited set; cycles do not imply runtime termination.
const implement='phase:implement', review='phase:review', deliver='phase:deliver';
export function assessDeclaredFlow(doc) {
  const ids=new Set(doc.entities.map(e=>e.id));
  const adjacency=new Map([...ids].map(id=>[id,[]]));
  for(const edge of doc.relationships) {
    if(!ids.has(edge.from)||!ids.has(edge.to)) throw Error('Dangling declared transition');
    adjacency.get(edge.from).push(edge.to);
  }
  for(const next of adjacency.values()) next.sort();
  function findPath(start,target,excluded) {
    if(!ids.has(start)||!ids.has(target)||start===excluded||target===excluded) return null;
    const queue=[start], parent=new Map([[start,null]]);
    for(let i=0;i<queue.length;i++){
      const id=queue[i];
      if(id===target){const path=[];for(let p=id;p!==null;p=parent.get(p))path.push(p);return path.reverse();}
      for(const to of adjacency.get(id)) if(to!==excluded&&!parent.has(to)){parent.set(to,id);queue.push(to);}
    }
    return null;
  }
  const route=findPath(implement,deliver);
  const witness=findPath(implement,deliver,review);
  return {
    reviewDeclared:ids.has(implement)?(ids.has(review)?'pass':'warn'):'not-applicable',
    deliveryReachable:route?'pass':ids.has(implement)&&ids.has(deliver)?'warn':'unknown',
    reviewOnEveryDeclaredDeliveryPath:!route?'unknown':witness?'warn':'pass',
    bypassWitness:witness??[],
    scope:'Declared transitions only; does not establish runtime enforcement, completion or approval.'
  };
}
