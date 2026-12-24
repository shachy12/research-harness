import { Navigate, useLocation, useParams } from 'react-router'
import { placesOf } from './places'

/** An address from before the graph, chats and knowledge base were tabs of one page: go to the new one. */
export function OldAddress({ tab }: { tab?: 'knowledge' }) {
  const { projectId, nodeId } = useParams()
  const query = new URLSearchParams(useLocation().search)
  const places = placesOf(projectId!, '')
  return <Navigate replace to={tab ? places.page(query.get('page') ?? '') : places.node(nodeId!, query.get('file'))} />
}
